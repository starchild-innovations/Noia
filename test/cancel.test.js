// Cancel must stop a discussion wherever it is: no further model calls, no
// memory rewrite, and the run ends as "cancelled", not "completed" or "failed".
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { DiscussionOrchestrator } = require("../src/orchestrator/discussionOrchestrator");
const { startRun, cancelRun, getRunFinal } = require("../src/orchestrator/runManager");
const { RunCancelledError } = require("../src/services/cancellation");

const AGENT_TEXT = "Position: Mock\n\nSupporting Reasoning: Mock\n\nConfidence Level: Medium\n\nClaim Classification: Inferred\n\nMain Uncertainty: None\n\nCritique of Others: None\n\nRevised View: Same";

function kindOf({ systemPrompt, userPrompt }) {
  if (systemPrompt.includes("descriptive titles")) return "title";
  if (systemPrompt.includes("memory manager")) return "memory";
  if (systemPrompt.includes("extract claims")) return "claims";
  if (systemPrompt.includes("identify relationships")) return "graph";
  if (userPrompt.includes("Create a final synthesis")) return "final";
  return "agent";
}

class Store {
  constructor() {
    this.runs = {};
    this.memoryWrites = [];
  }
  async createRunRecord({ topic, title, rounds, settings }) {
    return { id: "run-cancel-test", title, topic, settings, rounds, roundMessages: [], finalReport: "", metadata: { status: "running" } };
  }
  async saveRun(run) { this.runs[run.id] = JSON.parse(JSON.stringify(run)); }
  async loadRun(runId) { return this.runs[runId]; }
  async loadAgent(agentId) { return { agentId, identity: `# ${agentId}`, system: `You are ${agentId}.`, memory: "# Memory", config: {} }; }
  async appendAgentSessionEntry() {}
  async saveExport() {}
  async readAgentMemory() { return "# Memory"; }
  async writeAgentMemory(agentId, content) { this.memoryWrites.push({ agentId, content }); }
  async updateAgentMemory(agentId, change) { this.memoryWrites.push({ agentId, content: change("# Memory") }); return true; }
  async listAgents() { return []; }
}

// A model stand-in. `onCall(kind, args)` may return a promise to wait on;
// with `honourSignal` it fails like a real provider call when the run is cancelled.
function mockLlm({ onCall = () => {}, honourSignal = true } = {}) {
  const calls = [];
  const answer = async (args) => {
    const kind = kindOf(args);
    calls.push(kind);
    if (honourSignal && args.signal && args.signal.aborted) throw new RunCancelledError();
    const wait = onCall(kind, args);
    if (wait) {
      await Promise.race([
        wait,
        new Promise((_, reject) => {
          if (honourSignal && args.signal) args.signal.addEventListener("abort", () => reject(new RunCancelledError()), { once: true });
        })
      ]);
    }
    const text = kind === "claims" ? "[]" : kind === "graph" ? "[]" : kind === "memory" ? "- learned something" : kind === "title" ? "A Title" : AGENT_TEXT;
    return { text, usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 } };
  };
  return { calls, generate: answer, generateStream: answer };
}

const never = () => new Promise(() => {});
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function listen(emitter) {
  const events = [];
  for (const name of ["run-cancelled", "run-complete", "run-error", "final-report", "memory-update-start", "memory-update-complete", "evaluation-start"]) {
    emitter.on(name, () => events.push(name));
  }
  return events;
}

describe("Cancelling a discussion", () => {
  it("during the final report: the call is stopped, nothing follows, memory is not rewritten", async () => {
    const store = new Store();
    const controller = new AbortController();
    const llm = mockLlm({ onCall: (kind) => (kind === "final" ? never() : null) });
    const orchestrator = new DiscussionOrchestrator({ store, openaiService: llm, defaultModel: "m" });
    const emitter = new EventEmitter();
    const events = listen(emitter);

    const running = orchestrator.runDiscussion({ topic: "t", title: "T", rounds: 2, settings: {}, emitter, signal: controller.signal });
    while (!llm.calls.includes("final")) await tick(5);
    const callsBefore = llm.calls.length;
    controller.abort();
    const run = await running;

    assert.equal(run.metadata.status, "cancelled");
    assert.ok(run.metadata.cancelledAt);
    assert.equal(run.metadata.error, undefined);
    assert.equal(llm.calls.length, callsBefore, `further calls: ${llm.calls.slice(callsBefore).join(",")}`);
    assert.deepEqual(store.memoryWrites, []);
    assert.deepEqual(events, ["run-cancelled"]);
    assert.equal(store.runs[run.id].metadata.status, "cancelled");
    // The round that finished before the cancel is kept, with its token count.
    assert.equal(run.roundMessages.length, 1);
    assert.equal(run.metadata.tokenUsage.total_tokens, 90);
  });

  it("right after the final report arrives: the report is kept, memory update and evaluation are skipped", async () => {
    const store = new Store();
    let cancelled = false;
    // This stand-in ignores the signal, like a reply that was already on its way.
    const llm = mockLlm({ honourSignal: false, onCall: (kind) => { if (kind === "final") cancelled = true; } });
    const orchestrator = new DiscussionOrchestrator({ store, openaiService: llm, defaultModel: "m" });
    const emitter = new EventEmitter();
    const events = listen(emitter);

    const run = await orchestrator.runDiscussion({ topic: "t", title: "T", rounds: 2, settings: {}, emitter, checkCancelled: () => cancelled });

    assert.equal(run.metadata.status, "cancelled");
    assert.ok(run.finalReport.length > 0);
    assert.ok(!llm.calls.includes("memory") && !llm.calls.includes("claims"), llm.calls.join(","));
    assert.deepEqual(store.memoryWrites, []);
    assert.deepEqual(events, ["final-report", "run-cancelled"]);
  });

  it("during the memory update: a reply that arrives after the cancel is not written", async () => {
    const store = new Store();
    let cancelled = false;
    let release;
    const gate = new Promise((r) => { release = r; });
    const llm = mockLlm({ honourSignal: false, onCall: (kind) => (kind === "memory" ? gate : null) });
    const orchestrator = new DiscussionOrchestrator({ store, openaiService: llm, defaultModel: "m" });
    const emitter = new EventEmitter();
    const events = listen(emitter);

    const running = orchestrator.runDiscussion({ topic: "t", title: "T", rounds: 2, settings: {}, emitter, checkCancelled: () => cancelled });
    while (llm.calls.filter((k) => k === "memory").length < 3) await tick(5);
    cancelled = true;
    release();
    const run = await running;

    assert.equal(run.metadata.status, "cancelled");
    assert.deepEqual(store.memoryWrites, []);
    assert.ok(!llm.calls.includes("claims"));
    assert.ok(!events.includes("memory-update-complete") && !events.includes("evaluation-start"), events.join(","));
  });

  it("while every agent is waiting on a hung provider: ends at once as cancelled, with no retry", async () => {
    const store = new Store();
    const controller = new AbortController();
    const llm = mockLlm({ onCall: (kind) => (kind === "agent" ? never() : null) });
    const orchestrator = new DiscussionOrchestrator({ store, openaiService: llm, defaultModel: "m", fullConfig: { agentRetries: 3, agentRetryDelayMs: 5000 } });

    const running = orchestrator.runDiscussion({ topic: "t", title: "T", rounds: 3, settings: {}, signal: controller.signal });
    while (llm.calls.filter((k) => k === "agent").length < 3) await tick(5);
    const started = Date.now();
    controller.abort();
    const run = await running;

    assert.equal(run.metadata.status, "cancelled");
    assert.ok(Date.now() - started < 500);
    assert.equal(llm.calls.filter((k) => k === "agent").length, 3);
  });

  it("cancelling during a retry pause does not wait the pause out", async () => {
    const store = new Store();
    const controller = new AbortController();
    const llm = {
      calls: 0,
      async generate() { return { text: "A Title", usage: null }; },
      async generateStream() { this.calls += 1; throw Object.assign(new Error("503 overloaded"), { status: 503 }); }
    };
    const orchestrator = new DiscussionOrchestrator({ store, openaiService: llm, defaultModel: "m", fullConfig: { agentRetries: 2, agentRetryDelayMs: 60000 } });

    const running = orchestrator.runDiscussion({ topic: "t", title: "T", rounds: 2, settings: {}, signal: controller.signal });
    while (llm.calls < 3) await tick(5);
    await tick(30);
    const started = Date.now();
    controller.abort();
    const run = await running;

    assert.equal(run.metadata.status, "cancelled");
    assert.ok(Date.now() - started < 500, "waited for the retry pause");
    assert.equal(llm.calls, 3);
  });

  it("through the run manager: cancelRun aborts the call in flight and the stream hears run-cancelled", async () => {
    const store = new Store();
    const llm = mockLlm({ onCall: (kind) => (kind === "final" ? never() : null) });
    const orchestrator = new DiscussionOrchestrator({ store, openaiService: llm, defaultModel: "m" });

    const emitter = startRun("run-cancel-test", orchestrator, { topic: "t", title: "T", rounds: 2, settings: {} });
    const ended = new Promise((resolve) => emitter.once("run-cancelled", resolve));
    while (!llm.calls.includes("final")) await tick(5);
    assert.equal(cancelRun("run-cancel-test"), true);
    await ended;

    assert.equal(getRunFinal("run-cancel-test").event, "run-cancelled");
    assert.equal(store.runs["run-cancel-test"].metadata.status, "cancelled");
    assert.deepEqual(store.memoryWrites, []);
  });

  it("a run that is not cancelled still completes and updates memory", async () => {
    const store = new Store();
    const llm = mockLlm();
    const orchestrator = new DiscussionOrchestrator({ store, openaiService: llm, defaultModel: "m" });
    const run = await orchestrator.runDiscussion({ topic: "t", title: "T", rounds: 2, settings: {}, signal: new AbortController().signal });
    assert.equal(run.metadata.status, "completed");
    assert.equal(store.memoryWrites.length, 3);
    assert.ok(llm.calls.includes("claims"));
  });

  // An embedding stand-in whose calls wait until the run's signal stops them.
  function hangingEmbeddings({ hangOn }) {
    const calls = [];
    const wait = (name, signal) => {
      calls.push({ name, hasSignal: Boolean(signal) });
      if (name !== hangOn) return Promise.resolve(name === "embed" ? null : []);
      return new Promise((_, reject) => {
        if (signal) signal.addEventListener("abort", () => reject(new RunCancelledError()), { once: true });
      });
    };
    return {
      calls,
      model: "embed-test",
      isAvailable: () => true,
      embed: (text, { signal } = {}) => wait("embed", signal),
      embedBatch: (texts, { signal } = {}) => wait("embedBatch", signal),
      searchSimilar: () => []
    };
  }

  it("while the topic's embedding call hangs: ends at once as cancelled, before any agent is called", async () => {
    const store = new Store();
    const controller = new AbortController();
    const llm = mockLlm();
    const embeddingService = hangingEmbeddings({ hangOn: "embed" });
    const orchestrator = new DiscussionOrchestrator({ store, openaiService: llm, defaultModel: "m", embeddingService });
    const emitter = new EventEmitter();
    const events = listen(emitter);

    const running = orchestrator.runDiscussion({ topic: "t", title: "T", rounds: 2, settings: {}, emitter, signal: controller.signal });
    while (embeddingService.calls.length === 0) await tick(5);
    controller.abort();
    const run = await running;

    assert.equal(run.metadata.status, "cancelled");
    assert.deepEqual(embeddingService.calls, [{ name: "embed", hasSignal: true }]);
    assert.deepEqual(llm.calls, [], "no model call after the cancel");
    assert.deepEqual(events, ["run-cancelled"]);
  });

  it("while the memory index's embedding call hangs after the run: ends at once as cancelled", async () => {
    const store = new Store();
    store.readAgentMemory = async () => "# Memory\n\n## Session: earlier\nA section long enough to be indexed for recall.";
    const controller = new AbortController();
    const llm = mockLlm();
    const embeddingService = hangingEmbeddings({ hangOn: "embedBatch" });
    const orchestrator = new DiscussionOrchestrator({ store, openaiService: llm, defaultModel: "m", embeddingService });
    const emitter = new EventEmitter();
    const events = listen(emitter);

    const running = orchestrator.runDiscussion({ topic: "t", title: "T", rounds: 2, settings: {}, emitter, signal: controller.signal });
    while (!embeddingService.calls.some((c) => c.name === "embedBatch")) await tick(5);
    controller.abort();
    const run = await running;

    assert.equal(run.metadata.status, "cancelled");
    assert.ok(embeddingService.calls.every((c) => c.hasSignal), JSON.stringify(embeddingService.calls));
    assert.ok(!llm.calls.includes("claims"), "no evaluation call after the cancel");
    assert.ok(events.includes("run-cancelled") && !events.includes("run-complete"));
  });
});
