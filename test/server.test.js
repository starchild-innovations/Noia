// Tests of the real server wiring (server.js createApp): headers, limits, error
// replies, and whole runs driven through the HTTP API against a local stand-in
// for the model provider.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { startStubProvider } = require("./helpers/stubProvider");
const { makePdf } = require("./helpers/makePdf");

let stub;
let server;
let baseUrl;
let tmpDir;
let config;
let createApp;
let countsAsDiscussionStart;
let describeListenError;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, urlPath, body, headers = {}) {
  const init = { method, headers: { ...headers } };
  if (typeof body === "string") {
    init.body = body;
    init.headers["content-type"] = "application/json";
  } else if (body instanceof FormData) {
    init.body = body;
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers["content-type"] = "application/json";
  }
  const res = await fetch(baseUrl + urlPath, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, text, body: json };
}

// fetch() tidies "%2e" out of a path before sending; this sends the path as written.
function rawRequest(method, rawPath) {
  return new Promise((resolve, reject) => {
    const url = new URL(baseUrl);
    const req = http.request({ method, hostname: url.hostname, port: url.port, path: rawPath }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => resolve({ status: res.statusCode, text: data }));
    });
    req.on("error", reject);
    req.end();
  });
}

function uploadForm(name, type, buffer) {
  const form = new FormData();
  form.append("file", new Blob([buffer], { type }), name);
  return form;
}

async function waitForStatus(runId, wanted, headers = {}, timeoutMs = 10000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    const res = await call("GET", `/api/runs/${runId}`, undefined, headers);
    last = res.body && res.body.run && res.body.run.metadata ? res.body.run.metadata.status : null;
    if (wanted.includes(last)) return { run: res.body.run, ms: Date.now() - started };
    await sleep(40);
  }
  throw new Error(`run ${runId} did not reach ${wanted.join("/")} within ${timeoutMs} ms (last status: ${last})`);
}

function listen(app) {
  return new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
}

// Runs fn against a second copy of the app (same data), so the runs it starts
// do not count toward the main app's limit of 10 discussion starts a minute.
async function withOwnApp(fn) {
  const own = await listen(createApp());
  const mainUrl = baseUrl;
  baseUrl = `http://127.0.0.1:${own.address().port}`;
  try {
    await fn();
  } finally {
    baseUrl = mainUrl;
    await new Promise((r) => own.close(r));
  }
}

describe("Server", () => {
  before(async () => {
    stub = await startStubProvider();
    process.env.OPENAI_BASE_URL = stub.baseUrl;

    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "noia-server-"));
    ({ config } = require("../src/config"));
    config.dataDir = tmpDir;
    config.storageBackend = "file";
    config.requireAuth = false;
    config.adminApiKey = "admin-test-key";
    config.nodeEnv = "test";
    config.llmProvider = "openai";
    config.openai.apiKey = "sk-test";
    config.openai.retries = 0;
    config.openai.timeoutMs = 5000;
    config.agentRetries = 0;
    config.search.apiKey = "";

    const { ensureBootstrap } = require("../src/storage/bootstrap");
    await ensureBootstrap();

    ({ createApp, countsAsDiscussionStart, describeListenError } = require("../server"));
    await require("../src/routes/api").initializeStore();

    server = await listen(createApp());
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (stub) await stub.close();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // ── Headers and error replies ──

  it("sends a Content-Security-Policy outside production too", async () => {
    const res = await call("GET", "/");
    assert.equal(res.status, 200);
    const csp = res.headers.get("content-security-policy") || "";
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /script-src-attr 'none'/);
    assert.match(csp, /img-src 'self' data:/);
    assert.doesNotMatch(csp, /upgrade-insecure-requests/);
    const api = await call("GET", "/api/health");
    assert.ok(api.headers.get("content-security-policy"));
  });

  it("malformed JSON is a 400 with a plain message, not a 500", async () => {
    const res = await call("POST", "/api/discussions", "{bad");
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "The request body is not valid JSON.");
    assert.ok(res.body.requestId);
  });

  it("a request body over 2 MB is a 413", async () => {
    const res = await call("POST", "/api/discussions", { topic: "x".repeat(3 * 1024 * 1024) });
    assert.equal(res.status, 413);
    assert.match(res.body.error, /too large/);
  });

  it("an upload over 10 MB is a 413", async () => {
    const res = await call("POST", "/api/documents/upload", uploadForm("big.txt", "text/plain", Buffer.alloc(11 * 1024 * 1024, 97)));
    assert.equal(res.status, 413);
    assert.match(res.body.error, /file is too large/);
  });

  it("an unknown /api address answers 404 in JSON, not the web page", async () => {
    const res = await call("GET", "/api/users");
    assert.equal(res.status, 404);
    assert.equal(res.body.error, "No such API endpoint.");
  });

  it("describes a busy port in one plain line", () => {
    const line = describeListenError(Object.assign(new Error("listen EADDRINUSE: address already in use 127.0.0.1:3000"), { code: "EADDRINUSE" }), { host: "127.0.0.1", port: 3000 });
    assert.match(line, /^Port 3000 is already in use on 127\.0\.0\.1\./);
    assert.match(line, /set PORT in \.env/);
    assert.doesNotMatch(line, /\n/);
  });

  // ── Documents ──

  it("uploads a PDF and extracts its text", async () => {
    const res = await call("POST", "/api/documents/upload", uploadForm("notes.pdf", "application/pdf", makePdf("Perovskite stability notes")));
    assert.equal(res.status, 201, res.text);
    assert.ok(res.body.textLength > 0);
    const doc = await call("GET", `/api/documents/${res.body.id}`);
    assert.match(doc.body.extractedText, /Perovskite stability notes/);
  });

  it("a broken PDF is refused with a 422", async () => {
    const res = await call("POST", "/api/documents/upload", uploadForm("bad.pdf", "application/pdf", Buffer.from("not a pdf at all")));
    assert.equal(res.status, 422);
    assert.match(res.body.error, /^PDF extraction failed/);
  });

  // ── Agents ──

  it("saving a model for an agent that does not exist is a 404 and creates nothing", async () => {
    const res = await call("PUT", "/api/agents/ghost2/config", { model: "x" });
    assert.equal(res.status, 404);
    const dirs = await fs.readdir(path.join(tmpDir, "agents"));
    assert.ok(!dirs.includes("ghost2"), dirs.join(","));
  });

  it("deleting a custom agent removes it for good", async () => {
    const created = await call("POST", "/api/agents", { name: "Devil Advocate" });
    assert.equal(created.status, 201);
    const agentDir = path.join(tmpDir, "agents", "devil-advocate");
    await fs.access(path.join(agentDir, "identity.md"));

    const saved = await call("PUT", "/api/agents/devil-advocate/config", { model: "gpt-4.1" });
    assert.equal(saved.status, 200);

    const deleted = await call("DELETE", "/api/agents/devil-advocate");
    assert.equal(deleted.status, 200);
    await assert.rejects(fs.access(agentDir));
    const list = await call("GET", "/api/agents");
    assert.ok(!list.body.agents.some((a) => a.id === "devil-advocate"));
    assert.ok(!list.body.roster.some((a) => a.id === "devil-advocate"));

    // What a restart would find: only the four built-in agents.
    const { ensureBootstrap } = require("../src/storage/bootstrap");
    const { getScientistAgentIds } = require("../src/agents/registry");
    await ensureBootstrap();
    assert.deepEqual(getScientistAgentIds().sort(), ["innovation-strategist", "research-synthesizer", "skeptical-reviewer"]);

    assert.equal((await call("DELETE", "/api/agents/devil-advocate")).status, 404);
  });

  it("built-in agents cannot be deleted, and a crafted ID cannot reach the agents folder", async () => {
    assert.equal((await call("DELETE", "/api/agents/coordinator")).status, 400);
    const dot = await rawRequest("DELETE", "/api/agents/%2e");
    assert.equal(dot.status, 400, dot.text);
    const dirs = (await fs.readdir(path.join(tmpDir, "agents"))).sort();
    assert.deepEqual(dirs, ["coordinator", "innovation-strategist", "research-synthesizer", "skeptical-reviewer"]);
    await fs.access(path.join(tmpDir, "agents", "coordinator", "identity.md"));
  });

  // ── Whole runs against the stand-in provider ──

  it("a run completes end to end", async () => {
    stub.reset();
    const res = await call("POST", "/api/discussions", { topic: "A run that completes", rounds: 2 });
    assert.equal(res.status, 202, res.text);
    const { run } = await waitForStatus(res.body.runId, ["completed", "failed"]);
    assert.equal(run.metadata.status, "completed", run.metadata.error);
    assert.ok(run.finalReport.includes("2. Executive Summary"));
    assert.ok(!run.finalReport.includes("Not provided."));
    assert.ok(run.metadata.tokenUsage.total_tokens > 0);
    assert.ok(stub.calls.some((c) => c.kind === "memory"));
  });

  it("Cancel during the final report stops the model call; the run ends cancelled and memory is untouched", async () => {
    stub.reset();
    stub.hold("final");
    const memoryPath = path.join(tmpDir, "agents", "research-synthesizer", "memory.md");
    const memoryBefore = await fs.readFile(memoryPath, "utf8");

    const finalCall = stub.waitFor("final");
    const res = await call("POST", "/api/discussions", { topic: "Cancelled during the final report", rounds: 2 });
    assert.equal(res.status, 202, res.text);
    const held = await finalCall;

    const cancelled = await call("DELETE", `/api/discussions/${res.body.runId}`);
    assert.equal(cancelled.status, 200);
    const { run, ms } = await waitForStatus(res.body.runId, ["cancelled", "completed", "failed"], {}, 4000);
    assert.equal(run.metadata.status, "cancelled");
    assert.ok(ms < 2000, `cancel took ${ms} ms`);

    await sleep(150);
    assert.equal(held.aborted, true, "the request in flight was not stopped");
    const kinds = stub.calls.map((c) => c.kind);
    assert.ok(!kinds.includes("memory") && !kinds.includes("claims") && !kinds.includes("graph"), kinds.join(","));
    assert.equal(await fs.readFile(memoryPath, "utf8"), memoryBefore);
    // The debate round before it was paid for, and stays counted.
    assert.ok(run.metadata.tokenUsage.total_tokens >= 450);
    stub.release();
  });

  it("Cancel while the provider hangs ends the run at once, with no retries", async () => {
    stub.reset();
    stub.hold("agent");
    const agentCall = stub.waitFor("agent");
    const res = await call("POST", "/api/discussions", { topic: "Cancelled while the provider hangs", rounds: 2 });
    assert.equal(res.status, 202, res.text);
    await agentCall;
    await sleep(100);

    assert.equal((await call("DELETE", `/api/discussions/${res.body.runId}`)).status, 200);
    const { run, ms } = await waitForStatus(res.body.runId, ["cancelled", "completed", "failed"], {}, 4000);
    assert.equal(run.metadata.status, "cancelled");
    assert.ok(ms < 2000, `cancel took ${ms} ms`);

    await sleep(150);
    const agentCalls = stub.calls.filter((c) => c.kind === "agent");
    assert.equal(agentCalls.length, 3, "one call per agent, none repeated");
    assert.ok(agentCalls.every((c) => c.aborted));
    stub.release();
  });

  it("usage totals include cancelled runs", async () => {
    const res = await call("GET", "/api/usage");
    assert.equal(res.status, 200);
    assert.equal(res.body.totals.runCount, 3);
    assert.ok(res.body.recentRuns.some((r) => r.status === "cancelled" && r.tokenUsage.total_tokens > 0));
  });

  it("an agent on a model with no price on record: the run, export and usage say the cost leaves it out", () => withOwnApp(async () => {
    stub.reset();
    assert.equal((await call("PUT", "/api/agents/skeptical-reviewer/config", { model: "gpt-5" })).status, 200);
    try {
      const res = await call("POST", "/api/discussions", { topic: "An agent on an unpriced model", rounds: 2 });
      assert.equal(res.status, 202, res.text);
      const { run } = await waitForStatus(res.body.runId, ["completed", "failed"]);
      assert.equal(run.metadata.status, "completed", run.metadata.error);
      assert.ok(run.metadata.modelUsage["gpt-5"].total_tokens > 0);

      const loaded = await call("GET", `/api/runs/${run.id}`);
      assert.deepEqual(loaded.body.cost.unpricedModels, ["gpt-5"]);
      assert.ok(loaded.body.cost.totalCost > 0, "the priced calls still count");

      const md = await call("GET", `/api/runs/${run.id}/export/md`);
      assert.match(md.text, /\*\*Cost:\*\* ~\$[0-9.]+ \+ gpt-5 tokens not priced/);

      const usage = await call("GET", "/api/usage");
      assert.equal(usage.body.byModel["gpt-5"].priced, false);
      assert.equal(usage.body.byModel[config.openai.model].priced, true);
      assert.deepEqual(usage.body.totals.unpricedModels, ["gpt-5"]);
      assert.deepEqual(usage.body.recentRuns.find((r) => r.id === run.id).unpricedModels, ["gpt-5"]);
    } finally {
      await call("PUT", "/api/agents/skeptical-reviewer/config", { model: "" });
    }
  }));

  it("cancelling a run that has already finished says so, instead of 'cancellation requested'", () => withOwnApp(async () => {
    stub.reset();
    const res = await call("POST", "/api/discussions", { topic: "Finished before Cancel", rounds: 2 });
    assert.equal(res.status, 202, res.text);
    await waitForStatus(res.body.runId, ["completed", "failed"]);
    await sleep(50);
    const late = await call("DELETE", `/api/discussions/${res.body.runId}`);
    assert.equal(late.status, 409);
    assert.match(late.body.error, /already finished/);
    // A run that never existed is still a 404.
    assert.equal((await call("DELETE", "/api/discussions/no-such-run")).status, 404);
  }));

  // ── With REQUIRE_AUTH=true ──

  describe("with REQUIRE_AUTH=true", () => {
    const admin = { "x-api-key": "admin-test-key" };
    let userA;
    let userB;

    before(async () => {
      config.requireAuth = true;
      userA = (await call("POST", "/api/users", { name: "A" }, admin)).body.user;
      userB = (await call("POST", "/api/users", { name: "B" }, admin)).body.user;
    });

    after(() => {
      config.requireAuth = false;
    });

    it("the health check answers without a key and gives away nothing else", async () => {
      const res = await call("GET", "/api/health");
      assert.equal(res.status, 200);
      assert.deepEqual(Object.keys(res.body).sort(), ["status", "time"]);
      assert.equal((await call("GET", "/api/runs")).status, 401);
    });

    it("deleting a user that does not exist is a 404, not a revoked key", async () => {
      const typo = await call("DELETE", "/api/users/user-typo", undefined, admin);
      assert.equal(typo.status, 404);
      assert.equal(typo.body.error, "User not found. No key was revoked.");

      const notText = await call("POST", "/api/users", { name: 5 }, admin);
      assert.deepEqual([notText.status, notText.body.error], [400, "User name must be text."]);
      const gone = (await call("POST", "/api/users", { name: "Gone" }, admin)).body.user;
      const key = { "x-api-key": gone.apiKey };
      assert.equal((await call("GET", "/api/runs", undefined, key)).status, 200);
      assert.equal((await call("DELETE", `/api/users/${gone.id}`, undefined, admin)).status, 200);
      assert.notEqual((await call("GET", "/api/runs", undefined, key)).status, 200);
      assert.equal((await call("DELETE", `/api/users/${gone.id}`, undefined, admin)).status, 404);
    });

    it("what was made before login was turned on is open to every user, as the README says", async () => {
      config.requireAuth = false;
      const doc = (await call("POST", "/api/documents/upload", uploadForm("old.txt", "text/plain", Buffer.from("Made before login.")))).body;
      const tmpl = (await call("POST", "/api/templates", { name: "Old", topic: "t", rounds: 2 })).body.template;
      config.requireAuth = true;
      const key = { "x-api-key": userB.apiKey };
      assert.ok((await call("GET", "/api/documents", undefined, key)).body.documents.some((d) => d.id === doc.id));
      assert.equal((await call("DELETE", `/api/documents/${doc.id}`, undefined, key)).status, 200);
      const shared = await call("PUT", `/api/templates/${tmpl.id}/share`, { shared: false }, key);
      assert.equal(shared.body.openBecause, "it has no owner");
      assert.equal((await call("DELETE", `/api/templates/${tmpl.id}`, undefined, key)).status, 200);
      const own = (await call("POST", "/api/templates", { name: "Mine", topic: "t", rounds: 2 }, key)).body.template;
      assert.equal((await call("PUT", `/api/templates/${own.id}/share`, { shared: false }, key)).body.openBecause, null);
    });

    it("a run cannot use another user's document", async () => {
      stub.reset();
      const keyA = { "x-api-key": userA.apiKey };
      const keyB = { "x-api-key": userB.apiKey };
      const doc = await call("POST", "/api/documents/upload", uploadForm("a.txt", "text/plain", Buffer.from("User A's private notes.")), keyA);
      assert.equal(doc.status, 201, doc.text);

      const refused = await call("POST", "/api/discussions", { topic: "t", rounds: 2, settings: { documentIds: [doc.body.id] } }, keyB);
      assert.equal(refused.status, 404);
      assert.equal(refused.body.error, `Document not found: ${doc.body.id}`);
      const missing = await call("POST", "/api/discussions", { topic: "t", rounds: 2, settings: { documentIds: ["doc-00000000"] } }, keyB);
      assert.equal(missing.body.error, "Document not found: doc-00000000");
      assert.equal((await call("GET", "/api/runs", undefined, keyB)).body.total, 0);
      assert.equal(stub.calls.length, 0);

      const malformed = await call("POST", "/api/discussions", { topic: "t", rounds: 2, settings: { documentIds: doc.body.id } }, keyA);
      assert.equal(malformed.status, 400);

      const own = await call("POST", "/api/discussions", { topic: "A's own document", rounds: 2, settings: { documentIds: [doc.body.id] } }, keyA);
      assert.equal(own.status, 202, own.text);
      const { run } = await waitForStatus(own.body.runId, ["completed", "failed"], keyA);
      assert.equal(run.metadata.status, "completed", run.metadata.error);
    });
  });

  it("sharing a template says when everyone sees it anyway", async () => {
    const made = (await call("POST", "/api/templates", { name: "Open", topic: "t", rounds: 2 })).body.template;
    const off = await call("PUT", `/api/templates/${made.id}/share`, { shared: false });
    assert.deepEqual(off.body, { ok: true, shared: false, openBecause: "login is off" });
    assert.ok((await call("GET", "/api/templates")).body.templates.some((t) => t.id === made.id));
    await call("DELETE", `/api/templates/${made.id}`);
  });

  // ── Rate limit for starting discussions ──

  it("only starting a discussion or a branch counts toward the stricter limit", async () => {
    assert.equal(countsAsDiscussionStart({ method: "POST", path: "/api/discussions" }), true);
    assert.equal(countsAsDiscussionStart({ method: "POST", path: "/api/runs/run-1/branch" }), true);
    assert.equal(countsAsDiscussionStart({ method: "DELETE", path: "/api/discussions/run-1" }), false);
    assert.equal(countsAsDiscussionStart({ method: "GET", path: "/api/discussions/active" }), false);
    assert.equal(countsAsDiscussionStart({ method: "POST", path: "/api/discussions/run-1/input" }), false);
    assert.equal(countsAsDiscussionStart({ method: "GET", path: "/api/discussions/run-1/stream" }), false);

    // A fresh app has fresh counters.
    const second = await listen(createApp());
    const saved = baseUrl;
    baseUrl = `http://127.0.0.1:${second.address().port}`;
    try {
      for (let i = 0; i < 12; i += 1) {
        assert.equal((await call("GET", "/api/discussions/active")).status, 200);
        assert.equal((await call("DELETE", "/api/discussions/no-such-run")).status, 404);
      }
      for (let i = 0; i < 10; i += 1) {
        assert.equal((await call("POST", "/api/discussions", {})).status, 400);
      }
      const eleventh = await call("POST", "/api/discussions", {});
      assert.equal(eleventh.status, 429);
      assert.match(eleventh.body.error, /Too many discussions started/);
      // Cancelling still works while starting is limited.
      assert.equal((await call("DELETE", "/api/discussions/no-such-run")).status, 404);
    } finally {
      baseUrl = saved;
      await new Promise((r) => second.close(r));
    }
  });

  // ── Embedding calls and re-evaluation ──

  it("Cancel while an embedding call hangs ends the run at once", async () => {
    stub.reset();
    stub.hold("embeddings");
    // A fresh app: the one above has used most of its allowance of new discussions.
    const second = await listen(createApp());
    const saved = baseUrl;
    baseUrl = `http://127.0.0.1:${second.address().port}`;
    try {
      const embeddingCall = stub.waitFor("embeddings");
      const res = await call("POST", "/api/discussions", { topic: "Cancelled while an embedding call hangs", rounds: 2 });
      assert.equal(res.status, 202, res.text);
      const held = await embeddingCall;
      await sleep(100);

      assert.equal((await call("DELETE", `/api/discussions/${res.body.runId}`)).status, 200);
      const { run, ms } = await waitForStatus(res.body.runId, ["cancelled", "completed", "failed"], {}, 4000);
      assert.equal(run.metadata.status, "cancelled");
      assert.ok(ms < 2000, `cancel took ${ms} ms`);

      await sleep(150);
      assert.equal(held.aborted, true, "the embedding request in flight was not stopped");
      assert.equal(stub.embeddingCalls.length, 1, "the embedding request was sent once");
      assert.ok(!stub.calls.some((c) => c.kind === "agent"), "no agent was called after the cancel");
    } finally {
      stub.release();
      baseUrl = saved;
      await new Promise((r) => second.close(r));
    }
  });

  it("an evaluation re-run through the API is added to the run's tokens and cost", async () => {
    stub.reset();
    const list = await call("GET", "/api/runs");
    const done = list.body.runs.find((r) => r.status === "completed");
    assert.ok(done, "no completed run to evaluate");
    const before = (await call("GET", `/api/runs/${done.id}`)).body.run.metadata.tokenUsage.total_tokens;

    const res = await call("POST", `/api/runs/${done.id}/evaluate`);
    assert.equal(res.status, 200, res.text);
    const modelCalls = stub.calls.length; // claims and graph calls, 150 tokens each in the stub
    assert.ok(modelCalls >= 2, `expected claim and graph calls, saw ${modelCalls}`);
    const after = (await call("GET", `/api/runs/${done.id}`)).body.run.metadata.tokenUsage.total_tokens;
    assert.equal(after, before + modelCalls * 150);
  });

  it("a re-run whose model calls fail keeps the saved evaluation and says why", async () => {
    stub.reset();
    const list = await call("GET", "/api/runs");
    const done = list.body.runs.find((r) => r.status === "completed");
    assert.equal((await call("POST", `/api/runs/${done.id}/evaluate`)).status, 200);
    const before = (await call("GET", `/api/runs/${done.id}/evaluation`)).body;
    assert.ok(before.graph.nodes.length > 0);
    try {
      stub.fail("claims");
      const res = await call("POST", `/api/runs/${done.id}/evaluate`);
      assert.equal(res.status, 502, res.text);
      assert.match(res.body.error, /saved one was kept\. Claims could not be read from \d+ of \d+ replies: /);
      assert.deepEqual((await call("GET", `/api/runs/${done.id}/evaluation`)).body, before);
    } finally {
      stub.reset();
    }
  });
});
