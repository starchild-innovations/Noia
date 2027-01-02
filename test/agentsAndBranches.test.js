// Agents, branches, notes and evaluation through the HTTP API, on file storage.
// Kept apart from server.test.js because the app allows only 10 discussion
// starts a minute.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { startStubProvider } = require("./helpers/stubProvider");

let stub;
let server;
let baseUrl;
let tmpDir;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, urlPath, body) {
  const res = await fetch(baseUrl + urlPath, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

async function ended(runId) {
  // Not too often: the API takes 120 requests a minute, and on a busy computer quick
  // polling used them up, so a later request in this file was refused.
  for (let i = 0; i < 100; i += 1) {
    const { run } = (await call("GET", `/api/runs/${runId}`)).body;
    if (run && run.metadata.status !== "running") return run;
    await sleep(150);
  }
  throw new Error("the run did not end in time");
}

const start = async (body) => ended((await call("POST", "/api/discussions", { rounds: 2, title: "T", ...body })).body.runId);

describe("Agents and branches through the API", () => {
  before(async () => {
    stub = await startStubProvider();
    process.env.OPENAI_BASE_URL = stub.baseUrl;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "noia-agents-branches-"));
    const { config } = require("../src/config");
    Object.assign(config, { dataDir: tmpDir, storageBackend: "file", requireAuth: false, nodeEnv: "test", llmProvider: "openai", agentRetries: 0 });
    Object.assign(config.openai, { apiKey: "sk-test", retries: 0, timeoutMs: 1500, model: "gpt-4.1-mini" });
    config.search.apiKey = "";
    await require("../src/storage/bootstrap").ensureBootstrap();
    await require("../src/routes/api").initializeStore();
    const { createApp } = require("../server");
    server = await new Promise((resolve) => {
      const s = createApp().listen(0, "127.0.0.1", () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (stub) await stub.close();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("a memory save based on an old version is refused, and the new lines stay", async () => {
    const id = "skeptical-reviewer";
    const agent = (await call("GET", "/api/agents")).body.agents.find((a) => a.id === id);
    const opened = (await call("GET", `/api/agents/${id}/memory`)).body;
    assert.equal(agent.memoryVersion, opened.version);

    await start({ topic: "adds to memory" }); // the run adds lines meanwhile
    const snapshots = async () => (await call("GET", `/api/agents/${id}/snapshots`)).body.snapshots.length;
    const before = await snapshots();
    const refused = await call("PUT", `/api/agents/${id}/memory`, { memory: `${opened.memory}- My edit.\n`, version: opened.version });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /has changed since you opened it/);
    assert.equal(await snapshots(), before);

    const current = (await call("GET", `/api/agents/${id}/memory`)).body;
    assert.match(current.memory, /Stub memory line/);
    const edited = `${current.memory}- My edit.\n`;
    const saved = await call("PUT", `/api/agents/${id}/memory`, { memory: edited, version: current.version });
    assert.equal(saved.status, 200);
    // The reply's version is good for the next save.
    assert.equal((await call("PUT", `/api/agents/${id}/memory`, { memory: `${edited}- Again.\n`, version: saved.body.version })).status, 200);
    // A caller that sends no version still replaces the memory.
    assert.equal((await call("PUT", `/api/agents/${id}/memory`, { memory: "# Memory\n" })).status, 200);
    assert.equal((await call("GET", `/api/agents/${id}/memory`)).body.memory, "# Memory\n");
  });

  it("creating an agent never replaces one that is there", async () => {
    assert.equal((await call("POST", "/api/agents", { name: "Stats Expert", system: "S", memory: "# Memory\n\n- Keep me.\n" })).status, 201);
    const again = await call("POST", "/api/agents", { name: "stats expert!", system: "Other" });
    assert.equal(again.status, 409);
    assert.match(again.body.error, /"stats-expert" already exists/);
    assert.match((await call("GET", "/api/agents/stats-expert/memory")).body.memory, /Keep me/);
  });

  it("the cost estimate counts every agent that takes part", async () => {
    const estimate = async (query) => (await call("GET", `/api/cost/estimate?model=gpt-4.1&rounds=4&topicLength=200${query}`)).body.estimate.estimatedCost;
    // The three built-in debaters and stats-expert, created above.
    assert.equal(await estimate(""), await estimate("&agentCount=4"));
    assert.equal((await call("DELETE", "/api/agents/stats-expert")).status, 200);
    assert.equal(await estimate(""), await estimate("&agentCount=3"));
  });

  it("an agent's settings take only a model, and a refused request changes nothing", async () => {
    const url = "/api/agents/skeptical-reviewer/config";
    const { config } = require("../src/config");
    const file = path.join(config.dataDir, "agents", "skeptical-reviewer", "config.json");
    await fs.writeFile(file, JSON.stringify({ model: "gpt-4.1", webSearch: false }));
    for (const body of [{ identity: "I", system: "S" }, { model: "gpt-5", system: "S" }, {}]) {
      const res = await call("PUT", url, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.body.error, /^Nothing was saved: .*Send only "model"/);
    }
    assert.match((await call("PUT", url, { system: "S" })).body.error, /cannot change system/);
    assert.deepEqual((await call("GET", url)).body.agent.config, { model: "gpt-4.1", webSearch: false });
    // Settings written to the file by hand are kept when the model changes.
    assert.equal((await call("PUT", url, { model: "" })).status, 200);
    assert.deepEqual((await call("GET", url)).body.agent.config, { webSearch: false });
    await fs.writeFile(file, "{}");
  });

  it("a model of the other provider is refused before anything is sent", async () => {
    const url = "/api/agents/coordinator/config";
    const { config } = require("../src/config");
    const file = path.join(config.dataDir, "agents", "coordinator", "config.json");
    const runs = async () => (await call("GET", "/api/runs")).body.total;
    const before = await runs();
    stub.calls.length = 0;
    // With a base URL, the service behind it decides which models there are.
    assert.equal((await call("PUT", url, { model: "claude-sonnet-5-6" })).status, 200);
    delete process.env.OPENAI_BASE_URL;
    try {
      const refused = await call("POST", "/api/discussions", { topic: "x", rounds: 2 });
      assert.equal(refused.status, 400);
      assert.match(refused.body.error, /^Not started: the model set for Coordinator cannot be used\. "claude-sonnet-5-6" is an Anthropic model/);
      assert.equal(stub.calls.length, 0);
      assert.equal(await runs(), before);

      assert.match((await call("PUT", url, { model: "claude-opus-5-6" })).body.error, /^Not saved: /);
      assert.equal((await call("PUT", url, { model: "my-own-model" })).status, 200);
      const byRequest = await call("POST", "/api/discussions", { topic: "x", rounds: 2, settings: { model: "claude-opus-5-6" } });
      assert.match(byRequest.body.error, /^Not started: "claude-opus-5-6"/);
    } finally {
      process.env.OPENAI_BASE_URL = stub.baseUrl;
      await fs.writeFile(file, "{}");
    }
  });

  it("only the other provider's own model names count as wrong", () => {
    const { wrongProviderModel } = require("../src/services/llmFactory");
    const saved = process.env.OPENAI_BASE_URL;
    delete process.env.OPENAI_BASE_URL;
    try {
      for (const ok of ["gpt-6-luna", "o3", "ft:gpt-4.1:me::1", "my-model", "", undefined]) assert.equal(wrongProviderModel(ok, "openai"), null, ok);
      assert.ok(wrongProviderModel("claude-haiku-5-5", "openai"));
      for (const wrong of ["gpt-6-luna", "o3-mini"]) assert.ok(wrongProviderModel(wrong, "anthropic"), wrong);
      assert.equal(wrongProviderModel("claude-haiku-5-5", "Anthropic"), null);
    } finally {
      process.env.OPENAI_BASE_URL = saved;
    }
  });

  it("the settings of an agent that does not exist are a 404", async () => {
    const res = await call("GET", "/api/agents/nope/config");
    assert.equal(res.status, 404);
    assert.equal(res.body.error, "Agent not found.");
  });

  it("notes added at the same moment are all saved, and deleting some leaves the rest", async () => {
    const run = await start({ topic: "notes", settings: { autoMemory: false } });
    const url = `/api/runs/${run.id}/annotations`;
    const added = await Promise.all(Array.from({ length: 10 }, (_, i) => call("POST", url, { round: 1, text: `note ${i}` })));
    assert.ok(added.every((r) => r.status === 201));
    assert.equal((await call("GET", url)).body.annotations.length, 10);
    await Promise.all(added.slice(0, 4).map((r) => call("DELETE", `${url}/${r.body.annotation.id}`)));
    assert.deepEqual((await call("GET", url)).body.annotations.map((a) => a.text).sort(), ["note 4", "note 5", "note 6", "note 7", "note 8", "note 9"]);
    assert.equal((await call("DELETE", `${url}/ann-none`)).status, 404);
  });

  it("a branch goes on with the run's custom stages", async () => {
    const stages = [
      { name: "brainstorm", instruction: "Generate wild ideas." },
      { name: "stress-test", instruction: "Find the flaws." },
      { name: "final-synthesis", instruction: "" }
    ];
    const run = await start({ topic: "stages", rounds: 3, stages, settings: { autoMemory: false } });
    assert.deepEqual(run.roundMessages.map((r) => r.stage), ["brainstorm", "stress-test", "final-synthesis"]);
    stub.calls.length = 0;
    const branch = await call("POST", `/api/runs/${run.id}/branch`, { round: 1 });
    assert.equal(branch.status, 202);
    const branched = await ended(branch.body.runId);
    assert.deepEqual(branched.roundMessages.map((r) => r.stage), ["brainstorm", "stress-test", "final-synthesis"]);
    assert.ok(stub.calls.filter((c) => c.kind === "agent").every((c) => c.input.includes("Find the flaws.")));
    // A branch of the branch has them too.
    assert.deepEqual(branched.stages, stages);
  });

  it("a branch that is refused leaves no run behind", async () => {
    const run = await start({ topic: "document", settings: { autoMemory: false } });
    // The document this run used has been deleted since.
    const file = path.join(tmpDir, "runs", `${run.id}.json`);
    await fs.writeFile(file, JSON.stringify({ ...run, settings: { ...run.settings, documentIds: ["doc-gone"] } }));
    const before = (await call("GET", "/api/runs")).body.total;
    const refused = await call("POST", `/api/runs/${run.id}/branch`, { round: 1 });
    assert.equal(refused.status, 404);
    assert.match(refused.body.error, /Document not found/);
    assert.equal((await call("GET", "/api/runs")).body.total, before);
  });

  it("an evaluation made with another model than the run's is costed at that model's price", async () => {
    const run = await start({ topic: "evaluate", settings: { autoMemory: false } });
    // The run was made when the server's model was gpt-4.1; now it is gpt-4.1-mini.
    const file = path.join(tmpDir, "runs", `${run.id}.json`);
    await fs.writeFile(file, JSON.stringify({ ...run, metadata: { ...run.metadata, model: "gpt-4.1" } }));
    const before = (await call("GET", `/api/runs/${run.id}`)).body;
    assert.equal((await call("POST", `/api/runs/${run.id}/evaluate`)).status, 200);
    const after = (await call("GET", `/api/runs/${run.id}`)).body;
    const extra = after.run.metadata.tokenUsage.total_tokens - before.run.metadata.tokenUsage.total_tokens;
    assert.ok(extra > 0);
    assert.equal(after.run.metadata.modelUsage["gpt-4.1-mini"].total_tokens, extra);
    const { calculateCost } = require("../src/services/costCalculator");
    const added = calculateCost("gpt-4.1-mini", after.run.metadata.modelUsage["gpt-4.1-mini"]).totalCost;
    assert.ok(Math.abs(after.cost.totalCost - before.cost.totalCost - added) < 0.000002);
  });
});
