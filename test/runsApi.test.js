// The run list, the cost estimate, stages, branches and deleted runs through the HTTP
// API. A file of its own because the app allows only 10 discussion starts a minute.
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

describe("Runs through the API", () => {
  before(async () => {
    stub = await startStubProvider();
    process.env.OPENAI_BASE_URL = stub.baseUrl;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "noia-runs-api-"));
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

  it("the cost estimate refuses numbers a run cannot have, and the server stays up", async () => {
    for (const [query, message] of [
      ["rounds=999999999999999", "Rounds must be a whole number between 2 and 8."],
      ["rounds=1", "Rounds must be a whole number between 2 and 8."],
      ["rounds=-4", "Rounds must be a whole number between 2 and 8."],
      ["rounds=1e300", "Rounds must be a whole number between 2 and 8."],
      ["rounds=null", "Rounds must be a whole number between 2 and 8."],
      ["agentCount=0", "agentCount must be a whole number between 1 and 1000."],
      ["topicLength=99999999999", "topicLength must be a whole number between 0 and 2000000."],
      ["model=a&model=b", "Model must be text."]
    ]) {
      const res = await call("GET", `/api/cost/estimate?${query}`);
      assert.deepEqual([res.status, res.body.error], [400, message], query);
    }
    assert.equal((await call("GET", "/api/cost/estimate")).status, 200);
    assert.equal((await call("GET", "/api/cost/estimate?rounds=8&topicLength=0&agentCount=12")).status, 200);
  });

  it("an agent with a setting that is not text is refused, and is not left half made", async () => {
    for (const field of ["identity", "system", "memory", "purpose", "model"]) {
      const res = await call("POST", "/api/agents", { name: "Half Made", [field]: { a: 1 } });
      assert.equal(res.status, 400, field);
      assert.match(res.body.error, /must be text\.$/, field);
    }
    const { agents, roster } = (await call("GET", "/api/agents")).body;
    assert.ok(!agents.some((a) => a.id === "half-made") && !roster.some((a) => a.id === "half-made"));
  });

  it("stages that do not end with the final report are refused before anything is spent", async () => {
    stub.calls.length = 0;
    const refused = await call("POST", "/api/discussions", { topic: "t", rounds: 2, stages: [{ name: "debate" }, { name: "wrap-up" }] });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /^The last stage must be named "final-synthesis": .* It is named "wrap-up" now\.$/);
    assert.equal(stub.calls.length, 0);
    const run = await start({ topic: "t", stages: [{ name: "debate" }, { name: "Final Synthesis" }], settings: { autoMemory: false } });
    assert.equal(run.stages[1].name, "final-synthesis");
    assert.ok(run.finalReport.length > 0);
  });

  it("a branch from the last round is refused, and a branch of an old run without a report stage gets one", async () => {
    const run = await start({ topic: "last", settings: { autoMemory: false } });
    const before = (await call("GET", "/api/runs")).body.total;
    const refused = await call("POST", `/api/runs/${run.id}/branch`, { round: 2 });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /^Round 2 is the last round of this run/);
    assert.equal((await call("GET", "/api/runs")).body.total, before);

    // As v0.1.24 saved such a run.
    const file = path.join(tmpDir, "runs", `${run.id}.json`);
    await fs.writeFile(file, JSON.stringify({ ...run, stages: [{ name: "debate", instruction: "" }, { name: "wrap-up", instruction: "" }] }));
    const branched = await ended((await call("POST", `/api/runs/${run.id}/branch`, { round: 1 })).body.runId);
    assert.equal(branched.roundMessages[1].stage, "final-synthesis");
    assert.ok(branched.finalReport.length > 0);
  });

  it("a run deleted while it is being evaluated stays deleted", async () => {
    const run = await start({ topic: "deleted", settings: { autoMemory: false } });
    stub.reset();
    stub.hold("graph");
    const asked = stub.waitFor("graph");
    const evaluation = call("POST", `/api/runs/${run.id}/evaluate`);
    await asked; // the claims are read, and the last model call is on its way
    assert.equal((await call("DELETE", `/api/runs/${run.id}`)).status, 200);
    const reply = await evaluation; // the held call ends at the time limit
    stub.reset();
    assert.equal(reply.status, 404);
    assert.match(reply.body.error, /deleted while it was being evaluated/);
    assert.equal((await call("GET", `/api/runs/${run.id}`)).status, 404);
    assert.ok(!(await fs.readdir(path.join(tmpDir, "runs"))).some((name) => name.startsWith(run.id)));
  });

  it("the run list searches every saved run, not one page", async () => {
    const { total, runs } = (await call("GET", "/api/runs?limit=1")).body;
    assert.ok(total > 1 && runs.length === 1);
    const oldest = (await call("GET", `/api/runs?limit=1&page=${total}`)).body.runs[0];
    const found = (await call("GET", `/api/runs?limit=1&q=${encodeURIComponent(oldest.id.toUpperCase())}`)).body;
    assert.deepEqual([found.total, found.runs[0].id], [1, oldest.id]);
    assert.equal((await call("GET", "/api/runs?q=no-such-run-anywhere")).body.total, 0);
    assert.equal((await call("GET", "/api/runs?q=a&q=b")).status, 400);
    assert.deepEqual((await call("GET", "/api/runs?page=99999999999999999999999")).body.runs, []);
  });
});
