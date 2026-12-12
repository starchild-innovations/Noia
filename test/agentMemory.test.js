// Agent memory must survive a run. Recall picks a few related passages for the
// prompts; the stored memory itself is only ever added to, edited by the user,
// restored or pruned. These tests use the real stores with a stand-in model and
// a stand-in embedding service.
const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { DiscussionOrchestrator } = require("../src/orchestrator/discussionOrchestrator");
const { EmbeddingService } = require("../src/services/embeddingService");
const { indexAgentMemory, recallMemory } = require("../src/services/memoryIndex");
const { MemoryPruner } = require("../src/services/memoryPruner");
const { SnapshotService } = require("../src/services/snapshotService");
const { FileStore } = require("../src/storage/fileStore");
const { SqliteStore } = require("../src/storage/sqliteStore");

const IDS = ["research-synthesizer", "skeptical-reviewer", "innovation-strategist", "coordinator"];
const SCIENTISTS = IDS.slice(0, 3);
const AGENT_TEXT = "Position: Mock\n\nSupporting Reasoning: Mock\n\nConfidence Level: Medium\n\nClaim Classification: Inferred\n\nMain Uncertainty: None\n\nCritique of Others: None\n\nRevised View: Same";

const factsMemory = (n) => `# Memory\n\n${Array.from({ length: n }, (_, i) => `## Fact ${i + 1}\nDurable fact number ${i + 1} about the subject.`).join("\n\n")}\n`;
const countFacts = (memory) => (memory.match(/^## Fact \d+$/gm) || []).length;

// Embeds with a made-up vector per text. `fail` makes every request fail.
function fakeEmbeddings({ fail = false } = {}) {
  const real = new EmbeddingService({});
  const vector = (t) => [t.length % 7 + 1, t.length % 5 + 1, t.length % 3 + 1];
  return {
    model: "test-embedding",
    fail,
    isAvailable: () => true,
    async embed(text) { if (this.fail) throw new Error("embedding down"); return vector(text); },
    async embedBatch(texts) { if (this.fail) throw new Error("embedding down"); return texts.map(vector); },
    searchSimilar: real.searchSimilar.bind(real)
  };
}

function modelStub({ onMemory } = {}) {
  const prompts = [];
  const answer = async (args) => {
    const s = args.systemPrompt;
    const kind = s.includes("descriptive titles") ? "title"
      : s.includes("memory manager") ? "memory"
        : s.includes("extract claims") ? "claims"
          : s.includes("identify relationships") ? "graph"
            : args.userPrompt.includes("Create a final synthesis") ? "final" : "agent";
    prompts.push({ kind, ...args });
    if (kind === "memory" && onMemory) return onMemory(args);
    const text = kind === "claims" || kind === "graph" ? "[]" : kind === "memory" ? "- learned something new" : AGENT_TEXT;
    return { text, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
  };
  return { prompts, generate: answer, generateStream: answer };
}

const idOf = (args) => /^Agent: (\S+)/.exec(args.userPrompt)[1];

for (const backend of ["file", "sqlite"]) {
  describe(`Agent memory (${backend} store)`, () => {
    let tmpDir;
    let store;

    beforeEach(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "noia-memory-"));
      if (backend === "file") {
        store = new FileStore(tmpDir);
        await fs.mkdir(store.runsDir, { recursive: true });
      } else {
        store = new SqliteStore(path.join(tmpDir, "noia.db"));
      }
      for (const id of IDS) {
        await store.createAgent(id, { identity: `# ${id}\n`, system: `You are ${id}.\n`, memory: factsMemory(12) });
      }
    });

    afterEach(async () => {
      if (store.db) store.db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    async function runWith({ llm, embeddingService, settings = {} }) {
      const orchestrator = new DiscussionOrchestrator({ store, openaiService: llm, defaultModel: "m", embeddingService });
      const emitter = new EventEmitter();
      let memoryEvent = null;
      emitter.on("memory-update-complete", (d) => { memoryEvent = d; });
      const run = await orchestrator.runDiscussion({ topic: "t", title: "T", rounds: 2, settings, emitter });
      return { run, memoryEvent };
    }

    it("a run with recall on keeps every stored fact and adds the new lines", async () => {
      const embeddingService = fakeEmbeddings();
      for (const id of IDS) await indexAgentMemory({ store, embeddingService, agentId: id });
      const llm = modelStub();
      const { run, memoryEvent } = await runWith({ llm, embeddingService });

      for (const id of SCIENTISTS) {
        const memory = await store.readAgentMemory(id);
        assert.equal(countFacts(memory), 12, `${id} lost facts`);
        assert.ok(memory.startsWith("# Memory"), "the recalled text must not become the stored memory");
        assert.doesNotMatch(memory, /Relevant memories:/);
        assert.ok(memory.includes(`## Session: ${run.id}\n- learned something new`));
      }
      // The prompts still get the five recalled passages only.
      const agentPrompt = llm.prompts.find((p) => p.kind === "agent");
      assert.match(agentPrompt.systemPrompt, /Relevant memories:/);
      assert.equal((agentPrompt.systemPrompt.match(/## Fact \d+/g) || []).length, 5);
      assert.equal(memoryEvent.message, "Agent memories updated.");
      assert.deepEqual(memoryEvent.failed, []);
    });

    it("an edit saved while a run is going survives the run", async () => {
      const llm = modelStub({
        onMemory: async (args) => {
          await store.writeAgentMemory(idOf(args), "# Memory\n\n- My own note, typed during the run.\n");
          return { text: "- learned something new", usage: null };
        }
      });
      await runWith({ llm });
      for (const id of SCIENTISTS) {
        const memory = await store.readAgentMemory(id);
        assert.match(memory, /My own note, typed during the run\./);
        assert.match(memory, /- learned something new/);
        assert.equal(countFacts(memory), 0, "the replaced text must not come back");
      }
    });

    it("an edited memory is used in full until it is indexed again", async () => {
      const embeddingService = fakeEmbeddings();
      await indexAgentMemory({ store, embeddingService, agentId: "skeptical-reviewer" });
      await store.writeAgentMemory("skeptical-reviewer", "# Memory\n\n- A brand new note that replaces the facts.\n");

      const llm = modelStub();
      await runWith({ llm, embeddingService, settings: { autoMemory: false } });
      const prompt = llm.prompts.find((p) => p.kind === "agent" && p.systemPrompt.includes("You are skeptical-reviewer"));
      assert.match(prompt.systemPrompt, /A brand new note that replaces the facts/);
      assert.doesNotMatch(prompt.systemPrompt, /Durable fact/);
    });

    it("an index from another embedding model is not used", async () => {
      const embeddingService = fakeEmbeddings();
      await indexAgentMemory({ store, embeddingService, agentId: "coordinator" });
      const memory = await store.readAgentMemory("coordinator");
      const index = await store.loadMemoryEmbeddings("coordinator");
      const topicEmbedding = [1, 1, 1];
      assert.ok(recallMemory({ embeddingService, memory, index, topicEmbedding }));
      assert.equal(recallMemory({ embeddingService, memory, index: { ...index, model: "older-model" }, topicEmbedding }), null);
    });

    it("memory too short to index drops the old index", async () => {
      const embeddingService = fakeEmbeddings();
      await indexAgentMemory({ store, embeddingService, agentId: "coordinator" });
      await store.writeAgentMemory("coordinator", "- short\n");
      assert.deepEqual(await indexAgentMemory({ store, embeddingService, agentId: "coordinator" }), { indexed: true, chunks: 0 });
      assert.equal((await store.loadMemoryEmbeddings("coordinator")).chunks.length, 0);
    });

    it("a failing embedding service loses nothing", async () => {
      const embeddingService = fakeEmbeddings();
      for (const id of IDS) await indexAgentMemory({ store, embeddingService, agentId: id });
      embeddingService.fail = true;
      const { run, memoryEvent } = await runWith({ llm: modelStub(), embeddingService });
      assert.equal(run.metadata.status, "completed");
      assert.equal(memoryEvent.updated.length, 3);
      const memory = await store.readAgentMemory("skeptical-reviewer");
      assert.equal(countFacts(memory), 12);
      assert.match(memory, /- learned something new/);
      // The old index no longer matches, so the next run reads the whole memory.
      const index = await store.loadMemoryEmbeddings("skeptical-reviewer");
      assert.equal(recallMemory({ embeddingService, memory, index, topicEmbedding: [1, 1, 1] }), null);
    });

    it("says so when no memory could be updated", async () => {
      const llm = modelStub({ onMemory: () => { throw new Error("stub said no"); } });
      const { run, memoryEvent } = await runWith({ llm });
      assert.equal(run.metadata.status, "completed");
      assert.deepEqual(memoryEvent.updated, []);
      assert.equal(memoryEvent.failed.length, 3);
      assert.equal(memoryEvent.message, "Agent memories were not updated: stub said no");
      assert.equal(countFacts(await store.readAgentMemory("skeptical-reviewer")), 12);
    });

    it("names the agents whose memory could not be updated", async () => {
      const llm = modelStub({
        onMemory: (args) => {
          if (idOf(args) === "skeptical-reviewer") throw new Error("stub said no");
          return { text: "- learned something new", usage: null };
        }
      });
      const { memoryEvent } = await runWith({ llm });
      assert.equal(memoryEvent.updated.length, 2);
      assert.equal(memoryEvent.message, "Memory updated for Research Synthesizer, Innovation Strategist. Not updated: Skeptical Reviewer (stub said no).");
    });

    it("an agent that never reached the model learns nothing from its own error text", async () => {
      const llm = modelStub();
      const orchestrator = new DiscussionOrchestrator({ store, openaiService: llm, defaultModel: "m" });
      const run = { id: "run-x", topic: "t", metadata: { tokenUsage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } }, roundMessages: [{ round: 1, messages: [{ agentId: "skeptical-reviewer", content: "No reply: ...", error: "timeout" }] }] };
      const outcome = await orchestrator.updateAgentMemories(run, await orchestrator.loadAllAgentConfigs(), {});
      assert.equal(llm.prompts.length, 0);
      assert.equal(outcome.updated.length, 0);
      assert.equal(await store.readAgentMemory("skeptical-reviewer"), factsMemory(12));
    });

    it("two updates at once both land", async () => {
      await Promise.all([1, 2, 3, 4].map((n) => store.updateAgentMemory("coordinator", (m) => `${m}\n- line ${n}`)));
      const memory = await store.readAgentMemory("coordinator");
      for (const n of [1, 2, 3, 4]) assert.ok(memory.includes(`- line ${n}`));
    });

    it("an update for an agent that was deleted creates nothing", async () => {
      await store.deleteAgent("innovation-strategist");
      await assert.rejects(() => store.updateAgentMemory("innovation-strategist", (m) => `${m}x`), /no longer exists/);
      assert.ok(!(await store.listAgents()).includes("innovation-strategist"));
    });

    it("indexing skips an agent deleted while its embeddings were on the way", async () => {
      const embeddingService = fakeEmbeddings();
      const embedBatch = embeddingService.embedBatch.bind(embeddingService);
      embeddingService.embedBatch = async (texts) => { await store.deleteAgent("innovation-strategist"); return embedBatch(texts); };
      const result = await indexAgentMemory({ store, embeddingService, agentId: "innovation-strategist" });
      assert.equal(result.indexed, false);
      assert.ok(!(await store.listAgents()).includes("innovation-strategist"));
    });

    it("pruning keeps what was added meanwhile, and stops if the memory was rewritten", async () => {
      let during;
      const llmService = { generate: async () => { await during(); return { text: "Short summary of older facts.", usage: null }; } };
      const snapshotService = new SnapshotService(store);
      const pruner = new MemoryPruner({ store, llmService, snapshotService, embeddingService: fakeEmbeddings() });

      during = () => store.updateAgentMemory("coordinator", (m) => `${m.trimEnd()}\n\n## Session: late\n- added while pruning\n`);
      const pruned = await pruner.pruneAgentMemory("coordinator", { maxSections: 5, keepRecent: 2 });
      assert.equal(pruned.pruned, true);
      const memory = await store.readAgentMemory("coordinator");
      assert.match(memory, /## Summarized History\nShort summary/);
      assert.match(memory, /## Fact 12/);
      assert.match(memory, /added while pruning/);
      assert.equal((await snapshotService.listSnapshots("coordinator"))[0].label, "pre-prune");

      during = () => store.writeAgentMemory("skeptical-reviewer", "# Memory\n\n- Rewritten by the user.\n");
      const stopped = await pruner.pruneAgentMemory("skeptical-reviewer", { maxSections: 5, keepRecent: 2 });
      assert.equal(stopped.pruned, false);
      assert.equal(await store.readAgentMemory("skeptical-reviewer"), "# Memory\n\n- Rewritten by the user.\n");
    });

    it("pruning does not go ahead without its snapshot", async () => {
      const snapshotService = { createSnapshot: async () => { throw new Error("disk full"); } };
      const llmService = { generate: async () => ({ text: "Summary.", usage: null }) };
      const pruner = new MemoryPruner({ store, llmService, snapshotService });
      const result = await pruner.pruneAgentMemory("coordinator", { maxSections: 5, keepRecent: 2 });
      assert.equal(result.pruned, false);
      assert.equal(await store.readAgentMemory("coordinator"), factsMemory(12));
    });
  });
}
