// A reply that stops before it is finished must not pass for a finished one:
// at the length limit, at a content filter, or when the provider fails half-way.
// The first half talks to the local stub through the real OpenAI client.
const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { startStubProvider } = require("./helpers/stubProvider");
const { AnthropicService } = require("../src/services/anthropicService");
const { buildMarkdownExport, buildHtmlExport } = require("../src/services/exportBuilder");
const { ensureFinalReportStructure } = require("../src/services/outputValidator");
const { MemoryPruner } = require("../src/services/memoryPruner");
const { FileStore } = require("../src/storage/fileStore");
const { markCutOff } = require("../src/utils/cutOff");

const LENGTH = "the reply reached its length limit";
const FILTER = "the provider's content filter stopped the reply";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let stub;
let server;
let baseUrl;
let tmpDir;
let config;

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

// Starts a run, collects its stream and returns both with the saved run.
async function runIt(settings = {}) {
  const started = await call("POST", "/api/discussions", { topic: "a topic", title: "A title", rounds: 2, settings });
  assert.equal(started.status, 202);
  const { runId } = started.body;
  const raw = await (await fetch(`${baseUrl}/api/discussions/${runId}/stream`)).text(); // ends with the run
  const events = raw.split("\n\n").filter(Boolean).map((block) => ({
    event: /^event: (.*)$/m.exec(block)[1],
    data: JSON.parse(/^data: (.*)$/m.exec(block)[1])
  }));
  for (let i = 0; i < 100; i += 1) {
    const { run } = (await call("GET", `/api/runs/${runId}`)).body;
    if (run.metadata.status !== "running") return { run, events };
    await sleep(20);
  }
  throw new Error("the run did not end");
}

before(async () => {
  stub = await startStubProvider();
  process.env.OPENAI_BASE_URL = stub.baseUrl;
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "noia-cutoff-"));
  ({ config } = require("../src/config"));
  config.dataDir = tmpDir;
  config.storageBackend = "file";
  config.requireAuth = false;
  config.nodeEnv = "test";
  config.llmProvider = "openai";
  config.openai.apiKey = "sk-test";
  config.openai.retries = 1;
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

beforeEach(() => stub.reset());

describe("OpenAI replies that stop early", () => {
  const service = () => {
    const { OpenAIService } = require("../src/services/openaiService");
    return new OpenAIService({ ...config.openai });
  };
  const ask = { systemPrompt: "You are an agent.", userPrompt: "Go." };

  for (const method of ["generate", "generateStream"]) {
    it(`${method}: an incomplete reply keeps its text, tokens and sources, and says why it stopped`, async () => {
      stub.cite([{ title: "A page", url: "https://example.org/a" }]);
      stub.cutOff("agent");
      const cut = await service()[method](ask);
      assert.equal(cut.cutOff, LENGTH);
      assert.match(cut.text, /^Position:/);
      assert.equal(cut.usage.total_tokens, 150);
      assert.deepEqual(cut.sources, [{ title: "A page", url: "https://example.org/a" }]);
      assert.equal(stub.calls.length, 1, "a cut-off reply is not paid for twice");

      stub.cutOff("agent", "content_filter");
      assert.equal((await service()[method](ask)).cutOff, FILTER);
    });

    it(`${method}: a finished reply is not marked`, async () => {
      assert.equal((await service()[method](ask)).cutOff, null);
    });

    it(`${method}: a failed reply is tried again, then fails with the provider's reason`, async () => {
      stub.breakOff("agent", { message: "The server had an error" }, 1);
      const result = await service()[method](ask);
      assert.match(result.text, /Revised View:/);
      assert.equal(result.cutOff, null);
      assert.equal(stub.calls.length, 2);

      stub.breakOff("agent", { message: "The server had an error" });
      await assert.rejects(service()[method](ask), /^AppError: OpenAI did not answer after 2 tries: The server had an error\.$/);
    });

    it(`${method}: a prompt OpenAI will not take is not sent again`, async () => {
      stub.breakOff("agent", { code: "invalid_prompt", message: "Not allowed" });
      await assert.rejects(service()[method](ask), /^AppError: OpenAI rejected the request: Not allowed$/);
      assert.equal(stub.calls.length, 1);
    });
  }

  it("a stream that closes before the reply is finished is tried again, and its text is dropped first", async () => {
    stub.breakOff("agent", null, 1);
    let shown = "";
    let restarts = 0;
    const result = await service().generateStream({ ...ask, onToken: (t) => { shown += t; }, onRestart: () => { restarts += 1; shown = ""; } });
    assert.equal(restarts, 1);
    assert.equal(shown, result.text);
    assert.equal(shown.match(/Position:/g).length, 1);
  });
});

describe("Claude replies that stop early", () => {
  function serviceWith(stopReason, text = "Half an ans") {
    const service = new AnthropicService({ apiKey: "sk-ant-test", model: "m", maxOutputTokens: 1000, retries: 0, timeoutMs: 5000 });
    const reply = { stop_reason: stopReason, content: text ? [{ type: "text", text }] : [], usage: { input_tokens: 1, output_tokens: 1 } };
    service.client = { messages: { create: async () => reply, stream: () => ({ on() { return this; }, finalMessage: async () => reply }) } };
    return service;
  }

  for (const method of ["generate", "generateStream"]) {
    it(`${method}: max_tokens marks the reply, end_turn does not`, async () => {
      assert.equal((await serviceWith("max_tokens")[method]({})).cutOff, LENGTH);
      assert.equal((await serviceWith("end_turn")[method]({})).cutOff, null);
    });

    it(`${method}: a limit used up before any text says so`, async () => {
      await assert.rejects(serviceWith("max_tokens", "")[method]({}), /the reply reached its length limit before any text was written/);
    });
  }
});

describe("A run with cut-off replies", () => {
  it("names them on the run, in the history list and in both exports, and the report does not look finished", async () => {
    stub.cutOff("final");
    const { run, events } = await runIt();

    assert.equal(run.metadata.status, "completed");
    assert.deepEqual(run.metadata.cutOffs, [{ what: "Final report", reason: LENGTH }]);
    assert.ok(run.finalReport.includes(`[Cut off here: ${LENGTH}.]`));
    assert.match(run.finalReport, /10\. Safety Note \/ Disclaimer\nNot written: the reply was cut off before this section\./);
    assert.doesNotMatch(run.finalReport, /Not provided\./);
    assert.ok(run.finalReport.indexOf("[Cut off here") < run.finalReport.indexOf("Not written:"));
    assert.equal(events.find((e) => e.event === "final-report").data.cutOff, LENGTH);

    const listed = (await call("GET", "/api/runs")).body.runs.find((r) => r.id === run.id);
    assert.equal(listed.cutOffCount, 1);

    const md = (await call("GET", `/api/runs/${run.id}/export/md`)).text;
    assert.ok(md.includes(`**Not complete:** Cut off because ${LENGTH}: Final report.`), md.slice(0, 400));
    const html = (await call("GET", `/api/runs/${run.id}/export/html`)).text;
    assert.ok(html.includes(`<strong>Not complete:</strong> Cut off because ${LENGTH}: Final report.`));
  });

  it("an agent's cut-off reply is marked on its card and listed, and a branch from that round still lists it", async () => {
    stub.cutOff("agent", "content_filter");
    const { run, events } = await runIt();
    assert.equal(run.metadata.cutOffs.length, 3);
    assert.match(run.metadata.cutOffs[0].what, /, round 1$/);
    for (const message of run.roundMessages[0].messages) {
      assert.equal(message.cutOff, FILTER);
      assert.ok(message.content.includes(`[Cut off here: ${FILTER}.]`));
    }
    assert.equal(events.find((e) => e.event === "agent-response").data.cutOff, FILTER);
    // The coordinator is told, too.
    assert.ok(stub.calls.find((c) => c.kind === "final").input.includes("[Cut off here"));

    stub.reset();
    const branch = await call("POST", `/api/runs/${run.id}/branch`, { round: 1 });
    assert.equal(branch.status, 202);
    await (await fetch(`${baseUrl}/api/discussions/${branch.body.runId}/stream`)).text();
    const branched = (await call("GET", `/api/runs/${branch.body.runId}`)).body.run;
    assert.equal(branched.metadata.cutOffs.length, 3);
  });

  it("a final report that fails half-way is written again from the start, and shown once", async () => {
    stub.breakOff("final", { message: "The server had an error" }, 1);
    const { run, events } = await runIt();
    assert.equal(run.metadata.status, "completed");
    assert.deepEqual(run.metadata.cutOffs, []);
    let shown = "";
    for (const { event, data } of events) {
      if (event === "stream-restart" && data.agentId === "coordinator") shown = "";
      if (event === "coordinator-token") shown += data.token;
    }
    assert.ok(events.some((e) => e.event === "stream-restart"));
    assert.equal(shown, run.finalReport);
  });

  it("a final report that keeps failing fails the run with the provider's reason", async () => {
    stub.breakOff("final", { message: "The server had an error" });
    const { run } = await runIt();
    assert.equal(run.metadata.status, "failed");
    assert.match(run.metadata.error, /The server had an error/);
    assert.equal(run.finalReport, "");
  });

  it("a finished run has no such note", async () => {
    const { run } = await runIt();
    assert.deepEqual(run.metadata.cutOffs, []);
    assert.doesNotMatch(buildMarkdownExport(run), /Not complete|Cut off/);
    assert.doesNotMatch(buildHtmlExport(run), /Not complete|Cut off/);
    // Runs saved by earlier versions have no list at all.
    delete run.metadata.cutOffs;
    assert.doesNotMatch(buildMarkdownExport(run), /Not complete/);
  });
});

describe("Agent memory and cut-off replies", () => {
  const { DiscussionOrchestrator } = require("../src/orchestrator/discussionOrchestrator");

  async function memoryAfter(text) {
    const before = "# Memory\n\n- An older fact.\n";
    const stored = {};
    const orchestrator = new DiscussionOrchestrator({
      store: { async updateAgentMemory(id, change) { stored[id] = change(before); } },
      openaiService: { generate: async () => ({ text, usage: null, cutOff: LENGTH }) },
      defaultModel: "m"
    });
    const run = { id: "run-1", topic: "t", metadata: { tokenUsage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } },
      roundMessages: [{ round: 1, messages: [{ agentId: "skeptical-reviewer", content: "x" }] }] };
    const agentConfigs = { "skeptical-reviewer": { memory: before } };
    const outcome = await orchestrator.updateAgentMemories(run, agentConfigs, {});
    return { stored: stored["skeptical-reviewer"], outcome };
  }

  it("keeps the finished lines and leaves out the half-written one", async () => {
    const { stored, outcome } = await memoryAfter("- A whole line.\n- Half a li");
    assert.equal(stored, "# Memory\n\n- An older fact.\n\n## Session: run-1\n- A whole line.\n");
    assert.match(outcome.message, /^Agent memories updated\. An unfinished last line was left out for /);
  });

  it("drops a heading that the cut left with nothing under it", async () => {
    const { stored } = await memoryAfter("- A whole line.\n## Position\n- Half a li");
    assert.equal(stored, "# Memory\n\n- An older fact.\n\n## Session: run-1\n- A whole line.\n");
  });

  it("saves nothing when no line was finished, and says so", async () => {
    const { stored, outcome } = await memoryAfter("- Half a li");
    assert.equal(stored, undefined);
    assert.match(outcome.message, /^Agent memories were not updated: the reply reached its length limit/);
  });

  it("an unfinished summary never replaces old memory sections", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "noia-cutoff-prune-"));
    try {
      const store = new FileStore(dir);
      const memory = `# Memory\n\n${Array.from({ length: 25 }, (_, i) => `## Session: run-${i}\nFact ${i}.`).join("\n\n")}\n`;
      await store.createAgent("a", { identity: "i", system: "s", memory });
      const pruner = new MemoryPruner({ store, llmService: { generate: async () => ({ text: "Half a summ", cutOff: LENGTH }) } });
      const result = await pruner.pruneAgentMemory("a");
      assert.equal(result.pruned, false);
      assert.equal(result.error, LENGTH);
      assert.equal(await store.readAgentMemory("a"), memory);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("markCutOff", () => {
  it("closes an open code block, so the note and the rest stay readable", () => {
    const marked = markCutOff("1. Topic\n```js\nlet a = 1;", LENGTH);
    assert.equal(marked, `1. Topic\n\`\`\`js\nlet a = 1;\n\`\`\`\n\n[Cut off here: ${LENGTH}.]`);
    assert.match(ensureFinalReportStructure(marked, "t", LENGTH), /2\. Executive Summary\nNot written:/);
  });

  it("leaves a finished reply alone", () => {
    assert.equal(markCutOff("All of it.", null), "All of it.");
  });
});

describe("POST /api/discussions with fields that are not text", () => {
  for (const [name, body, message] of [
    ["topic", { topic: { a: 1 } }, "Topic must be text."],
    ["topic list", { topic: ["x"] }, "Topic must be text."],
    ["title", { topic: "t", title: 5 }, "Title must be text."],
    ["stage", { topic: "t", rounds: 2, stages: [null, {}] }, "Stage 1 must be an object with a name and an instruction."],
    ["stage name", { topic: "t", rounds: 2, stages: [{ name: 1 }, {}] }, "The name of stage 1 must be text."],
    ["stage instruction", { topic: "t", rounds: 2, stages: [{}, { instruction: [] }] }, "The instruction of stage 2 must be text."],
    ["settings", { topic: "t", settings: "fast" }, "Settings must be an object."],
    ["model", { topic: "t", settings: { model: {} } }, "The model setting must be text."]
  ]) {
    it(`${name}: 400 with a plain message, and no run is started`, () => {
      const { validateDiscussionRequest } = require("../src/services/outputValidator");
      assert.throws(() => validateDiscussionRequest(body), (err) => {
        assert.equal(err.statusCode, 400);
        assert.equal(err.message, message);
        return true;
      });
    });
  }

  it("through the API", async () => {
    const res = await call("POST", "/api/discussions", { topic: 123 });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "Topic must be text.");
  });
});

describe("Other API fields that are not text", () => {
  it("a memory that is missing or not text is refused, and the memory is kept", async () => {
    const id = "skeptical-reviewer";
    assert.equal((await call("PUT", `/api/agents/${id}/memory`, { memory: "# Memory\n\n- Kept.\n" })).status, 200);
    for (const body of [{ memory: 123 }, {}, { memory: null }, { memory: ["x"] }]) {
      const res = await call("PUT", `/api/agents/${id}/memory`, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.error, "Memory must be text.");
    }
    assert.equal((await call("GET", `/api/agents/${id}/memory`)).body.memory, "# Memory\n\n- Kept.\n");
  });

  it("annotations, templates, agents and the model setting answer 400, not 500", async () => {
    const { run } = await runIt();
    for (const [method, url, body, message] of [
      ["POST", `/api/runs/${run.id}/annotations`, { text: {} }, "Annotation text must be text."],
      ["POST", "/api/templates", { name: ["x"] }, "Template name must be text."],
      ["POST", "/api/templates", { name: "T", topic: {} }, "Template topic must be text."],
      ["POST", "/api/templates", { name: "T", rounds: "lots" }, "Rounds must be an integer between 2 and 8."],
      ["POST", "/api/templates", { name: "T", rounds: 12 }, "Rounds must be an integer between 2 and 8."],
      ["POST", "/api/templates", { name: "T", stages: "debate" }, "Stages must be a list."],
      ["POST", "/api/templates", { name: "T", settings: "on" }, "Settings must be an object."],
      ["POST", "/api/agents", { name: 42 }, "Agent name must be text."],
      ["PUT", "/api/agents/skeptical-reviewer/config", { model: 7 }, "Model must be text."]
    ]) {
      const res = await call(method, url, body);
      assert.equal(res.status, 400, url);
      assert.equal(res.body.error, message, url);
    }
    // Text still works, and an empty model still clears the override.
    assert.equal((await call("PUT", "/api/agents/skeptical-reviewer/config", { model: "m-1" })).body.config.model, "m-1");
    assert.deepEqual((await call("PUT", "/api/agents/skeptical-reviewer/config", { model: "" })).body.config, {});
    assert.equal((await call("POST", `/api/runs/${run.id}/annotations`, { text: "A note" })).status < 300, true);
    // What both pages send still saves.
    const saved = await call("POST", "/api/templates", {
      name: "Weekly", topic: "A topic", rounds: 3, stages: null,
      settings: { autoMemory: true, webSearch: false, interactive: false }
    });
    assert.equal(saved.status, 201);
    assert.equal(saved.body.template.rounds, 3);
    assert.equal((await call("POST", "/api/templates", { name: "Bare" })).body.template.rounds, 4);
  });
});
