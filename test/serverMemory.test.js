// Whole runs through the HTTP API: what happens to agent memory and to the pages
// an agent's web search cites. Kept apart from server.test.js because the app
// allows only 10 discussion starts a minute.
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
  const init = { method };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { "content-type": "application/json" };
  }
  const res = await fetch(baseUrl + urlPath, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, body: json };
}

async function waitForStatus(runId, wanted) {
  for (let i = 0; i < 250; i += 1) {
    const res = await call("GET", `/api/runs/${runId}`);
    if (wanted.includes(res.body?.run?.metadata?.status)) return { run: res.body.run };
    await sleep(40);
  }
  throw new Error(`run ${runId} did not reach ${wanted.join("/")} in time`);
}

describe("Agent memory and sources through the API", () => {
  before(async () => {
    stub = await startStubProvider();
    process.env.OPENAI_BASE_URL = stub.baseUrl;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "noia-server-memory-"));
    const { config } = require("../src/config");
    config.dataDir = tmpDir;
    config.storageBackend = "file";
    config.requireAuth = false;
    config.nodeEnv = "test";
    config.llmProvider = "openai";
    config.openai.apiKey = "sk-test";
    config.openai.retries = 0;
    config.openai.timeoutMs = 1500;
    config.agentRetries = 0;
    config.search.apiKey = "";
    await require("../src/storage/bootstrap").ensureBootstrap();
    const { createApp } = require("../server");
    await require("../src/routes/api").initializeStore();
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

  const MEMORY = (n) => `# Memory\n\n${Array.from({ length: n }, (_, i) => `## Fact ${i + 1}\nDurable fact number ${i + 1}.`).join("\n\n")}\n`;
  const indexedText = async (id) => {
    const index = await require("../src/storage/index").createStore().loadMemoryEmbeddings(id);
    return index ? index.chunks.map((c) => c.text).join("\n") : "";
  };
  const until = async (check) => {
    for (let i = 0; i < 100; i += 1) { if (await check()) return; await sleep(20); }
    throw new Error("condition not met in time");
  };
  it("a memory edit and a restore are indexed for recall, and a failing index does not lose the edit", async () => {
    stub.reset();
    const id = "skeptical-reviewer";
    assert.equal((await call("PUT", `/api/agents/${id}/memory`, { memory: MEMORY(12) })).status, 200);
    await until(async () => (await indexedText(id)).includes("fact number 12"));

    const edited = "# Memory\n\n- A note that replaces all the facts.\n";
    assert.equal((await call("PUT", `/api/agents/${id}/memory`, { memory: edited })).status, 200);
    await until(async () => (await indexedText(id)).includes("replaces all the facts"));
    assert.doesNotMatch(await indexedText(id), /Durable fact/);

    const { snapshots } = (await call("GET", `/api/agents/${id}/snapshots`)).body;
    assert.equal(snapshots[0].label, "pre-edit");
    assert.equal((await call("POST", `/api/agents/${id}/restore/${snapshots[0].id}`)).status, 200);
    assert.equal((await call("GET", `/api/agents/${id}/memory`)).body.memory, MEMORY(12));
    await until(async () => (await indexedText(id)).includes("fact number 12"));

    stub.fail("embeddings");
    assert.equal((await call("PUT", `/api/agents/${id}/memory`, { memory: edited })).status, 200);
    assert.equal((await call("GET", `/api/agents/${id}/memory`)).body.memory, edited);
    const reindex = await call("POST", `/api/agents/${id}/reindex-memory`);
    assert.equal(reindex.status, 502);
    assert.match(reindex.body.error, /could not be indexed/);

    // The next run's prompt holds the edit, not the facts still in the old index.
    stub.calls.length = 0;
    const start = await call("POST", "/api/discussions", { topic: "edited memory", title: "Edited", rounds: 2, settings: { autoMemory: false } });
    await waitForStatus(start.body.runId, ["completed"]);
    const prompts = stub.calls.filter((c) => c.kind === "agent").map((c) => c.instructions);
    assert.equal(prompts.filter((p) => p.includes("replaces all the facts")).length, 1);
    assert.ok(prompts.every((p) => !p.includes("Durable fact")));
    stub.reset();
  });

  it("the stream says which memories could not be updated", async () => {
    stub.reset();
    stub.fail("memory");
    stub.hold("title");
    const titled = stub.waitFor("title");
    const start = await call("POST", "/api/discussions", { topic: "memory failure", rounds: 2, settings: {} });
    await titled;
    const stream = await fetch(`${baseUrl}/api/discussions/${start.body.runId}/stream`);
    // The held title call times out and the run goes on with the stream connected.
    const text = await stream.text();
    const line = /event: memory-update-complete\ndata: (.*)\n/.exec(text);
    assert.ok(line, text.slice(0, 500));
    const data = JSON.parse(line[1]);
    assert.deepEqual(data.updated, []);
    assert.equal(data.failed.length, 3);
    assert.match(data.message, /^Agent memories were not updated: /);
    assert.doesNotMatch(text, /Agent memories updated\./);
    stub.reset();
  });

  it("pages cited by an agent's web search are kept on the run, in exports and in a branch", async () => {
    stub.reset();
    stub.cite([
      { title: "A [tricky](http://evil.example) <img src=x> title", url: "https://example.org/paper?a=1&b=2" },
      { title: "Bad link", url: "javascript:alert(1)" }
    ]);
    const start = await call("POST", "/api/discussions", { topic: "cited pages", title: "Cited", rounds: 2, settings: { webSearch: true, autoMemory: false } });
    const { run } = await waitForStatus(start.body.runId, ["completed"]);
    assert.equal(run._researchSources.length, 1);
    assert.equal(run._researchSources[0].url, "https://example.org/paper?a=1&b=2");
    assert.equal(run._researchSources[0].round, 1);
    assert.ok(run._researchSources[0].agentName);

    const md = (await call("GET", `/api/runs/${run.id}/export/md`)).text;
    assert.match(md, /## Sources\n\n1\. A \\\[tricky\\\]/);
    assert.ok(md.includes("<https://example.org/paper?a=1&b=2>"));
    assert.doesNotMatch(md, /javascript:/);
    const html = (await call("GET", `/api/runs/${run.id}/export/html`)).text;
    assert.ok(html.includes('href="https://example.org/paper?a=1&amp;b=2"'));
    assert.doesNotMatch(html, /javascript:|<img/);

    const listed = (await call("GET", "/api/runs")).body.runs.find((r) => r.id === run.id);
    assert.equal(listed.researchSourceCount, 1);

    stub.cite([]);
    const branch = await call("POST", `/api/runs/${run.id}/branch`, { round: 1 });
    const branched = await waitForStatus(branch.body.runId, ["completed"]);
    assert.equal(branched.run._researchSources.length, 1);
    stub.reset();
  });
});
