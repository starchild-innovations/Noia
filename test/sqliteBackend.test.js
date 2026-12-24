// Noia with STORAGE_BACKEND=sqlite on a new database, through the HTTP API.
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
let api;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, urlPath, body) {
  const res = await fetch(baseUrl + urlPath, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

async function finishedRun(body) {
  const { runId } = (await call("POST", "/api/discussions", body)).body;
  for (let i = 0; i < 250; i += 1) {
    const { run } = (await call("GET", `/api/runs/${runId}`)).body;
    if (run && run.metadata.status !== "running") return run;
    await sleep(40);
  }
  throw new Error("the run did not end in time");
}

describe("SQLite storage on a new database", () => {
  before(async () => {
    stub = await startStubProvider();
    process.env.OPENAI_BASE_URL = stub.baseUrl;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "noia-sqlite-"));
    const { config } = require("../src/config");
    Object.assign(config, { dataDir: tmpDir, storageBackend: "sqlite", sqlitePath: "", requireAuth: false, nodeEnv: "test", llmProvider: "openai", agentRetries: 0 });
    Object.assign(config.openai, { apiKey: "sk-test", retries: 0, timeoutMs: 1500 });
    config.search.apiKey = "";
    // An agent that is only in the files, not in the database.
    await fs.mkdir(path.join(tmpDir, "agents", "files-only"), { recursive: true });
    await fs.writeFile(path.join(tmpDir, "agents", "files-only", "identity.md"), "# Files\n");
    await fs.writeFile(path.join(tmpDir, "agents", "files-only", "system.md"), "You are in files.\n");

    await require("../src/storage/bootstrap").ensureBootstrap();
    api = require("../src/routes/api");
    await api.initializeStore();
    const { createApp } = require("../server");
    server = await new Promise((resolve) => {
      const s = createApp().listen(0, "127.0.0.1", () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (api) api.shutdownStore();
    if (stub) await stub.close();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("runs a discussion with the built-in agents", async () => {
    const ids = (await call("GET", "/api/agents")).body.agents.map((a) => a.id).sort();
    assert.deepEqual(ids, ["coordinator", "innovation-strategist", "research-synthesizer", "skeptical-reviewer"]);
    const run = await finishedRun({ topic: "first run", title: "First", rounds: 2 });
    assert.equal(run.metadata.error, undefined);
    assert.equal(run.metadata.status, "completed");
    assert.equal(run.roundMessages[0].messages.length, 3);
    assert.match((await call("GET", "/api/agents/skeptical-reviewer/memory")).body.memory, /Stub memory line/);
  });

  it("a custom agent still takes part after a restart, and starting again changes no agent", async () => {
    assert.equal((await call("POST", "/api/agents", { name: "Stats Expert", system: "You check statistics." })).status, 201);
    const memory = (await call("GET", "/api/agents/skeptical-reviewer/memory")).body.memory;
    // What a restart does: a fresh roster, then the store is set up again.
    const { removeAgent, getScientistAgentIds } = require("../src/agents/registry");
    removeAgent("stats-expert");
    await require("../src/storage/bootstrap").ensureBootstrap();
    await api.initializeStore();
    assert.ok(getScientistAgentIds().includes("stats-expert"));
    assert.ok(!getScientistAgentIds().includes("files-only"));
    assert.equal((await call("GET", "/api/agents/skeptical-reviewer/memory")).body.memory, memory);
    const run = await finishedRun({ topic: "after restart", title: "Second", rounds: 2 });
    assert.equal(run.metadata.status, "completed");
    assert.ok(run.roundMessages[0].messages.some((m) => m.agentId === "stats-expert"));
  });

  it("ten notes at once are all saved", async () => {
    const { runs } = (await call("GET", "/api/runs")).body;
    const replies = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      call("POST", `/api/runs/${runs[0].id}/annotations`, { round: 1, text: `note ${i}` })));
    assert.ok(replies.every((r) => r.status === 201));
    assert.equal((await call("GET", `/api/runs/${runs[0].id}/annotations`)).body.annotations.length, 10);
  });
});
