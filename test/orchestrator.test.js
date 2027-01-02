const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { DiscussionOrchestrator } = require("../src/orchestrator/discussionOrchestrator");

class MockLLMService {
  constructor(responses = []) {
    this._responses = responses;
    this._i = 0;
    this.calls = [];
  }

  async generate({ systemPrompt, userPrompt, override }) {
    this.calls.push({ systemPrompt, userPrompt, override });
    const response = this._responses[this._i] || {
      text: "Position: Mock\n\nSupporting Reasoning: Mock\n\nConfidence Level: Medium\n\nClaim Classification: Inferred\n\nMain Uncertainty: None\n\nCritique of Others: None\n\nRevised View: Same",
      usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 }
    };
    this._i++;
    return response;
  }
}

class MockStore {
  constructor() {
    this.runs = {};
    this.agents = {};
    this.sessions = [];
    this.exports = [];
  }

  async createRunRecord({ topic, title, rounds, settings }) {
    const run = {
      id: "test-run-001",
      title,
      topic,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      settings,
      rounds,
      roundMessages: [],
      finalReport: "",
      metadata: { status: "running" }
    };
    return run;
  }

  async saveRun(run) { this.runs[run.id] = run; }
  async loadRun(runId) { return this.runs[runId]; }

  async loadAgent(agentId) {
    return {
      agentId,
      identity: `# ${agentId}`,
      system: `You are the ${agentId} agent.`,
      memory: "# Memory",
      config: {}
    };
  }

  async appendAgentSessionEntry(agentId, runId, entry) {
    this.sessions.push({ agentId, runId, entry });
  }

  async saveExport(runId, text) {
    this.exports.push({ runId, text });
  }

  async readAgentMemory() { return "# Memory"; }
  async writeAgentMemory() {}
  async updateAgentMemory() { return true; }
  async listAgents() { return []; }
}

describe("DiscussionOrchestrator", () => {
  it("completes a 2-round discussion with mock service", async () => {
    const store = new MockStore();
    const llmService = new MockLLMService();
    const orchestrator = new DiscussionOrchestrator({
      store,
      openaiService: llmService,
      defaultModel: "test-model"
    });

    const emitter = new EventEmitter();
    const events = [];
    emitter.on("round-start", (d) => events.push({ type: "round-start", ...d }));
    emitter.on("agent-response", (d) => events.push({ type: "agent-response", ...d }));
    emitter.on("round-complete", (d) => events.push({ type: "round-complete", ...d }));
    emitter.on("final-report", (d) => events.push({ type: "final-report", ...d }));
    emitter.on("run-complete", (d) => events.push({ type: "run-complete", ...d }));

    const run = await orchestrator.runDiscussion({
      topic: "test topic",
      title: "Test",
      rounds: 2,
      settings: {},
      emitter
    });

    assert.equal(run.metadata.status, "completed");
    assert.ok(run.finalReport.length > 0);
    assert.ok(events.some((e) => e.type === "round-start"));
    assert.ok(events.some((e) => e.type === "final-report"));
    assert.ok(events.some((e) => e.type === "run-complete"));
    // Should have called LLM: 3 scientists (round 1) + 1 coordinator (round 2 = final)
    assert.ok(llmService.calls.length >= 4);
  });

  it("stops a run as soon as every agent fails, and says so", async () => {
    const store = new MockStore();
    const failing = {
      calls: 0,
      async generate() { this.calls++; const e = new Error("Connection error."); throw e; },
      async generateStream() { this.calls++; throw new Error("Connection error."); }
    };
    const orchestrator = new DiscussionOrchestrator({ store, openaiService: failing, defaultModel: "test-model" });
    const emitter = new EventEmitter();
    const responses = [];
    let runError = null;
    emitter.on("agent-response", (d) => responses.push(d));
    emitter.on("run-error", (d) => { runError = d; });
    await assert.rejects(
      orchestrator.runDiscussion({ topic: "t", title: "T", rounds: 3, settings: {}, emitter }),
      /No agent could reach the model in round 1/
    );
    assert.match(runError.message, /No agent could reach the model/);
    assert.ok(responses.length > 0);
    for (const r of responses) {
      assert.match(r.content, /^No reply: this agent could not reach the model/);
      // Not a transient error, so the agent did not repeat it and does not say so.
      assert.doesNotMatch(r.content, /repeated/);
      assert.doesNotMatch(r.content, /Not provided/);
    }
  });

  it("counts an agent's calls on its own model under that model", async () => {
    const { getScientistAgentIds } = require("../src/agents/registry");
    const special = getScientistAgentIds()[0];
    const store = new MockStore();
    const plainLoad = store.loadAgent.bind(store);
    store.loadAgent = async (id) => ({ ...(await plainLoad(id)), config: id === special ? { model: "gpt-5.4" } : {} });
    // Like the real services: the reply says which model served it.
    const llm = new MockLLMService();
    const plainGenerate = llm.generate.bind(llm);
    llm.generate = async (args) => ({ ...(await plainGenerate(args)), model: (args.override && args.override.model) || "test-model" });
    const orchestrator = new DiscussionOrchestrator({ store, openaiService: llm, defaultModel: "test-model" });
    const run = await orchestrator.runDiscussion({ topic: "t", title: "T", rounds: 2, settings: { streaming: false } });
    const special_calls = llm.calls.filter((c) => c.override && c.override.model === "gpt-5.4").length;
    assert.ok(special_calls >= 1);
    assert.deepEqual(Object.keys(run.metadata.modelUsage), ["gpt-5.4"]);
    assert.equal(run.metadata.modelUsage["gpt-5.4"].total_tokens, special_calls * 30);
    assert.equal(run.metadata.model, "test-model");
    assert.ok(run.metadata.tokenUsage.total_tokens > run.metadata.modelUsage["gpt-5.4"].total_tokens);
  });

  it("says when an agent repeated a failing call", async () => {
    const store = new MockStore();
    const busy = () => Object.assign(new Error("OpenAI did not answer after 1 try: provider error (500)."), { status: 502 });
    const failing = {
      async generate() { throw busy(); },
      async generateStream() { throw busy(); }
    };
    const orchestrator = new DiscussionOrchestrator({ store, openaiService: failing, defaultModel: "test-model", fullConfig: { agentRetries: 1, agentRetryDelayMs: 1 } });
    const emitter = new EventEmitter();
    const responses = [];
    emitter.on("agent-response", (d) => responses.push(d));
    emitter.on("run-error", () => {});
    await assert.rejects(orchestrator.runDiscussion({ topic: "t", title: "T", rounds: 3, settings: {}, emitter }), /No agent could reach the model/);
    assert.ok(responses.length > 0);
    for (const r of responses) {
      assert.match(r.content, /\(OpenAI did not answer after 1 try: provider error \(500\); all of that was repeated 1 more time\)/);
    }
    assert.equal(store.runs["test-run-001"].metadata.status, "failed");
    // The saved run keeps the reason; the page shows it under the run's status.
    assert.match(store.runs["test-run-001"].metadata.error, /No agent could reach the model in round 1/);
    // It counts the repeat too: each agent's call was sent twice, not once.
    assert.equal(
      store.runs["test-run-001"].metadata.error,
      "No agent could reach the model in round 1: OpenAI did not answer after 1 try: provider error (500); all of that was repeated 1 more time"
    );
  });

  it("respects cancellation between rounds", async () => {
    const store = new MockStore();
    const llmService = new MockLLMService();
    const orchestrator = new DiscussionOrchestrator({
      store,
      openaiService: llmService,
      defaultModel: "test-model"
    });

    let callCount = 0;
    const checkCancelled = () => {
      callCount++;
      return callCount > 1; // Cancel after first round check
    };

    const emitter = new EventEmitter();
    const run = await orchestrator.runDiscussion({
      topic: "cancel test",
      title: "Cancel",
      rounds: 4,
      settings: {},
      emitter,
      checkCancelled
    });

    assert.equal(run.metadata.status, "cancelled");
  });

  it("automatic pruning uses the MEMORY_* settings", async () => {
    const seen = [];
    const memoryPruner = {
      shouldAutoPrune: async (_agentId, threshold) => { seen.push(threshold); return true; },
      pruneAgentMemory: async (_agentId, { maxSections, keepRecent }) => { seen.push([maxSections, keepRecent]); return { pruned: true }; }
    };
    const orchestrator = new DiscussionOrchestrator({
      store: new MockStore(), openaiService: new MockLLMService(), defaultModel: "test-model", memoryPruner,
      fullConfig: { agentRetries: 0, memoryPrune: { maxSections: 10, keepRecent: 3, autoThreshold: 12 } }
    });
    await orchestrator.runDiscussion({ topic: "prune", title: "Prune", rounds: 2, settings: {} });
    assert.ok(seen.length >= 2);
    assert.deepEqual(seen.slice(0, 2), [12, [10, 3]]);
  });

  describe("summaries of earlier rounds", () => {
    async function runOf(rounds, stages = null) {
      const llm = new MockLLMService();
      const generate = llm.generate.bind(llm);
      llm.generate = async (args) => args.systemPrompt.includes("summarize scientific discussion")
        ? (llm.calls.push(args), { text: `SUMMARY ${llm.calls.length}`, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } })
        : generate(args);
      const emitter = new EventEmitter();
      let told = 0;
      emitter.on("compression-complete", () => { told += 1; });
      await new DiscussionOrchestrator({ store: new MockStore(), openaiService: llm, defaultModel: "test-model" })
        .runDiscussion({ topic: "t", title: "T", rounds, stages, settings: { autoMemory: false }, emitter });
      const made = llm.calls.flatMap((c, i) => (c.systemPrompt.includes("summarize scientific discussion") ? [`SUMMARY ${i + 1}`] : []));
      const unused = made.filter((text) => !llm.calls.some((c) => new RegExp(`Summary of prior discussion rounds:\\s+${text}\\b`).test(c.userPrompt)));
      return { made: made.length, unused, told };
    }

    it("are made only when a later round reads them", async () => {
      for (const [rounds, expected] of [[3, 0], [4, 0], [5, 1], [8, 4]]) {
        assert.deepEqual(await runOf(rounds), { made: expected, unused: [], told: expected }, `${rounds} rounds`);
      }
    });

    it("also with custom stages", async () => {
      const stages = ["a", "b", "c", "d", "final-synthesis"].map((name) => ({ name, instruction: "" }));
      assert.deepEqual(await runOf(5, stages), { made: 1, unused: [], told: 1 });
    });
  });

  it("says when the background research failed, and goes on without it", async () => {
    const { ResearchService } = require("../src/services/researchService");
    const research = new ResearchService({ provider: "tavily", apiKey: "k" });
    research.tavilySearch = async () => { throw Object.assign(new Error("x"), { reason: "Tavily refused the API key (status 401)" }); };
    const emitter = new EventEmitter();
    let told;
    emitter.on("research-complete", (e) => { told = e; });
    const run = await new DiscussionOrchestrator({
      store: new MockStore(), openaiService: new MockLLMService(), defaultModel: "test-model", researchService: research
    }).runDiscussion({ topic: "t", title: "T", rounds: 2, settings: { autoMemory: false }, emitter });
    assert.equal(run.metadata.status, "completed");
    assert.equal(run.metadata.researchError, "Tavily refused the API key (status 401)");
    assert.equal(told.error, run.metadata.researchError);

    research.tavilySearch = async () => []; // found nothing: not a failure
    const fine = await new DiscussionOrchestrator({
      store: new MockStore(), openaiService: new MockLLMService(), defaultModel: "test-model", researchService: research
    }).runDiscussion({ topic: "t", title: "T", rounds: 2, settings: { autoMemory: false } });
    assert.equal(fine.metadata.researchError, undefined);
  });

  it("accumulates token usage", async () => {
    const store = new MockStore();
    const llmService = new MockLLMService();
    const orchestrator = new DiscussionOrchestrator({
      store,
      openaiService: llmService,
      defaultModel: "test-model"
    });

    const run = await orchestrator.runDiscussion({
      topic: "tokens test",
      title: "Tokens",
      rounds: 2,
      settings: {}
    });

    assert.ok(run.metadata.tokenUsage.total_tokens > 0);
    assert.ok(run.metadata.tokenUsage.input_tokens > 0);
    assert.ok(run.metadata.tokenUsage.output_tokens > 0);
  });

  describe("guidance written in a pause", () => {
    const { buildMarkdownExport, buildHtmlExport } = require("../src/services/exportBuilder");

    async function guided(rounds, answers) {
      const llm = new MockLLMService();
      const orchestrator = new DiscussionOrchestrator({ store: new MockStore(), openaiService: llm, defaultModel: "test-model" });
      const emitter = new EventEmitter();
      const resumed = [];
      const started = [];
      emitter.on("round-resumed", (d) => resumed.push(d));
      emitter.on("round-start", (d) => started.push(d));
      const left = [...answers];
      const run = await orchestrator.runDiscussion({
        topic: "t", title: "T", rounds, settings: { interactive: true, streaming: false }, emitter, waitForInput: async () => left.shift()
      });
      const final = llm.calls.find((c) => c.userPrompt.includes("Create a final synthesis")).userPrompt;
      const inRound = (n) => llm.calls.filter((c) => c.userPrompt.includes(`Round: ${n}\n`)).map((c) => c.userPrompt);
      return { run, final, inRound, resumed, started };
    }

    it("reaches the final report when that is what comes next, and is saved and exported", async () => {
      const { run, final, started } = await guided(2, ["Focus on cost.\nAnd on <safety>."]);
      assert.match(final, /User guidance for this final report:\n\nFocus on cost\.\nAnd on <safety>\./);
      assert.equal(run.roundMessages[1].userInput, "Focus on cost.\nAnd on <safety>.");
      assert.equal(started[1].userInput, "Focus on cost.\nAnd on <safety>.");
      assert.match(buildMarkdownExport(run), /> User guidance: Focus on cost\.\n> And on <safety>\.\n/);
      assert.match(buildHtmlExport(run), /User guidance: Focus on cost\.\nAnd on &lt;safety&gt;\.<\/p>/);
    });

    it("goes to the round it was written for only; the report sees all of it in the transcript", async () => {
      const { run, final, inRound } = await guided(3, ["First note.", "Last note."]);
      assert.ok(inRound(2).length === 3 && inRound(2).every((p) => p.includes("User guidance for this round:\n\nFirst note.")));
      assert.deepEqual(run.roundMessages.map((r) => r.userInput), [undefined, "First note.", "Last note."]);
      assert.match(final, /User guidance: First note\./);
      assert.match(final, /User guidance for this final report:\n\nLast note\./);
    });

    it("Skip is not guidance", async () => {
      const { run, final, resumed } = await guided(2, ["(No additional user input)"]);
      assert.doesNotMatch(final, /User guidance|No additional user input/);
      assert.equal(resumed[0].userInput, "");
      assert.equal("userInput" in run.roundMessages[1], false);
    });
  });
});
