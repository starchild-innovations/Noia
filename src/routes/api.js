const express = require("express");
const { randomUUID, createHash } = require("crypto");
const { config } = require("../config");
const { createStore } = require("../storage/index");
const { ensureAgentsInStore } = require("../storage/bootstrap");
const { createLLMService, createLLMServiceForProvider, wrongProviderModel } = require("../services/llmFactory");
const { validateDiscussionRequest, textField, endsWithReport, FINAL_STAGE } = require("../services/outputValidator");
const { AppError } = require("../utils/errors");
const { DiscussionOrchestrator, accumulateUsage, countOtherModelUsage } = require("../orchestrator/discussionOrchestrator");
const { AGENTS, getAgent, getScientistAgentIds, addAgent, removeAgent, DEFAULT_AGENTS } = require("../agents/registry");
const { asyncRoute } = require("../middleware/asyncRoute");
const { startRun, cancelRun, resumeRun, getPausedState, getRunEmitter, getRunFinal, getActiveRunIds, getActiveRunUserId } = require("../orchestrator/runManager");
const { buildMarkdownExport, buildHtmlExport } = require("../services/exportBuilder");
const { ResearchService } = require("../services/researchService");
const { calculateCost, calculateRunCost, splitUsageByModel, estimateRunCost, formatCost, getModelPricing } = require("../services/costCalculator");
const { EmbeddingService } = require("../services/embeddingService");
const { indexAgentMemory } = require("../services/memoryIndex");
const { SnapshotService } = require("../services/snapshotService");
const { MemoryPruner } = require("../services/memoryPruner");
const { authMiddleware, requireAdmin, requireAdminIfAuth, invalidateUserCache } = require("../middleware/auth");
const { DocumentService } = require("../services/documentService");
const multer = require("multer");
const os = require("os");
const path = require("path");

const router = express.Router();

const store = createStore();
const llmService = createLLMService(config);
const researchService = new ResearchService(config.search);
const embeddingService = new EmbeddingService({ apiKey: config.openai.apiKey, embeddingModel: config.embedding.model });
const snapshotService = new SnapshotService(store);
const memoryPruner = new MemoryPruner({ store, llmService, snapshotService, embeddingService });
const documentService = new DocumentService({ store, embeddingService });
const upload = multer({
  dest: path.join(os.tmpdir(), "noia-uploads"),
  limits: { fileSize: 10 * 1024 * 1024 }  // 10 MB
});
// The model runs use unless a request names one: the chosen provider's model.
const DEFAULT_MODEL = config.llmProvider === "anthropic" ? config.anthropic.model : config.openai.model;

const orchestrator = new DiscussionOrchestrator({
  store,
  openaiService: llmService,
  researchService,
  defaultModel: DEFAULT_MODEL,
  fullConfig: config,
  embeddingService,
  memoryPruner,
  documentService
});

// Health check. It answers without an API key so Docker's HEALTHCHECK and
// uptime monitors work when REQUIRE_AUTH=true; in that case it says only that
// the server is up. The process details below are for setups with no login.
router.get("/health", (_req, res) => {
  const time = new Date().toISOString();
  if (config.requireAuth) {
    return res.json({ status: "ok", time });
  }
  const mem = process.memoryUsage();
  const uptime = process.uptime();
  res.json({
    status: "ok",
    time,
    uptime: Math.floor(uptime),
    activeRuns: getActiveRunIds().length,
    storage: config.storageBackend,
    memory: {
      rss: Math.round(mem.rss / 1024 / 1024),
      heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
      heapTotal: Math.round(mem.heapTotal / 1024 / 1024)
    },
    node: process.version
  });
});

router.use(authMiddleware(store));

function validatePathParam(value) {
  if (!value || value === "." || /[/\\]|\.\./.test(value)) {
    throw new AppError("Invalid parameter.", 400);
  }
}

// One message for every missing or not-yours run, so replies do not reveal
// which run IDs exist.
const RUN_NOT_FOUND = "Run not found.";

function assertRunOwner(run, req) {
  if (!config.requireAuth || !req.user) return;
  if (req.user.isAdmin) return;
  if (run.userId && run.userId !== req.user.id) {
    throw new AppError(RUN_NOT_FOUND, 404);
  }
}

function assertActiveRunOwner(runId, req) {
  if (!config.requireAuth || !req.user) return;
  if (req.user.isAdmin) return;
  const ownerId = getActiveRunUserId(runId);
  if (ownerId && ownerId !== req.user.id) {
    throw new AppError(RUN_NOT_FOUND, 404);
  }
}

router.post("/users", requireAdmin, async (req, res, next) => {
  try {
    const name = textField(req.body && req.body.name, "User name");
    if (!name) throw new AppError("User name is required.", 400);
    const user = await store.createUser({ name });
    invalidateUserCache();
    res.status(201).json({ user });
  } catch (error) {
    next(error);
  }
});

router.get("/users/me", (req, res) => {
  if (!req.user) return res.json({ user: null });
  res.json({ user: { id: req.user.id, name: req.user.name } });
});

router.delete("/users/:userId", requireAdmin, async (req, res, next) => {
  try {
    validatePathParam(req.params.userId);
    const deleted = await store.deleteUser(req.params.userId);
    invalidateUserCache();
    // A mistyped ID must not look like a key that has been revoked.
    if (!deleted) throw new AppError("User not found. No key was revoked.", 404);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

router.get("/runs", async (req, res, next) => {
  try {
    const page = Math.min(1_000_000, Math.max(1, parseInt(req.query.page, 10) || 1));
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const userId = config.requireAuth && req.user && !req.user.isAdmin ? req.user.id : undefined;
    // `q` looks in the title, topic and ID of every run, not only those on this page.
    const query = textField(req.query.q, "The search text (q)");
    const result = await store.listRuns({ page, limit, userId, query });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.get("/runs/compare", async (req, res, next) => {
  try {
    const idA = req.query.a;
    const idB = req.query.b;
    if (!idA || !idB) throw new AppError("Both run IDs (a, b) are required.", 400);
    validatePathParam(idA);
    validatePathParam(idB);
    const [runA, runB] = await Promise.all([store.loadRun(idA), store.loadRun(idB)]);
    assertRunOwner(runA, req);
    assertRunOwner(runB, req);
    let divergenceRound = null;
    if (runA.branchedFrom && runA.branchedFrom.runId === idB) {
      divergenceRound = runA.branchedFrom.round;
    } else if (runB.branchedFrom && runB.branchedFrom.runId === idA) {
      divergenceRound = runB.branchedFrom.round;
    }
    const costA = runA.metadata ? calculateRunCost(runA.metadata.model, runA.metadata.tokenUsage, runA.metadata.modelUsage) : null;
    const costB = runB.metadata ? calculateRunCost(runB.metadata.model, runB.metadata.tokenUsage, runB.metadata.modelUsage) : null;
    res.json({ runA: { run: runA, cost: costA }, runB: { run: runB, cost: costB }, divergenceRound });
  } catch (error) {
    next(error);
  }
});

router.delete("/runs/:runId", async (req, res, next) => {
  try {
    validatePathParam(req.params.runId);
    if (getActiveRunIds().includes(req.params.runId)) {
      throw new AppError("Cannot delete an active run. Cancel it first.", 400);
    }
    const run = await store.loadRun(req.params.runId);
    assertRunOwner(run, req);
    await store.deleteRun(req.params.runId);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

router.get("/runs/:runId", async (req, res, next) => {
  try {
    validatePathParam(req.params.runId);
    const run = await store.loadRun(req.params.runId);
    assertRunOwner(run, req);
    const cost = run.metadata ? calculateRunCost(run.metadata.model, run.metadata.tokenUsage, run.metadata.modelUsage) : null;
    res.json({ run, cost });
  } catch (error) {
    next(error);
  }
});

// A whole number from the query. A missing one is `fallback`; one outside the
// limits is refused, because the estimate counts through every round.
function queryNumber(value, fallback, { label, min, max }) {
  const text = textField(value, label);
  if (!text) return fallback;
  const number = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!(number >= min && number <= max)) {
    throw new AppError(`${label} must be a whole number between ${min} and ${max}.`, 400);
  }
  return number;
}

router.get("/cost/estimate", (req, res) => {
  const model = textField(req.query.model, "Model") || DEFAULT_MODEL;
  // A request, and so a topic, can be 2 MB at most; a run has 2 to 8 rounds.
  const topicLength = queryNumber(req.query.topicLength, 200, { label: "topicLength", min: 0, max: 2_000_000 });
  const rounds = queryNumber(req.query.rounds, 4, { label: "Rounds", min: 2, max: 8 });
  // Every agent but the coordinator takes part in a debate, custom ones too.
  const agentCount = queryNumber(req.query.agentCount, getScientistAgentIds().length, { label: "agentCount", min: 1, max: 1000 });
  const estimate = estimateRunCost(model, topicLength, rounds, agentCount);
  res.json({ estimate });
});

router.get("/usage", async (req, res, next) => {
  try {
    // Load runs scoped to current user when auth is enabled
    const userId = config.requireAuth && req.user && !req.user.isAdmin ? req.user.id : undefined;
    const result = await store.listRuns({ page: 1, limit: 100000, userId });
    const allRuns = result.runs || [];

    const totals = { input_tokens: 0, output_tokens: 0, total_tokens: 0, totalCost: 0, runCount: 0 };
    // Models that used tokens but have no price on record: the costs leave them out.
    const unpriced = new Set();
    const byModel = {};
    const byDay = {};
    const recentRuns = [];

    for (const run of allRuns) {
      // A cancelled run is billed for the calls it made before it stopped.
      if (!run.tokenUsage) continue;

      const usage = run.tokenUsage;
      const model = run.model || "unknown";
      // Each call at the price of the model that served it (an agent can have its own model).
      const cost = calculateRunCost(model, usage, run.modelUsage);

      totals.input_tokens += usage.input_tokens || 0;
      totals.output_tokens += usage.output_tokens || 0;
      totals.total_tokens += usage.total_tokens || 0;
      totals.totalCost += cost.totalCost;
      totals.runCount += 1;
      for (const m of cost.unpricedModels || []) unpriced.add(m);

      // Per-model aggregation: a run that used two models counts under both.
      for (const [m, part] of splitUsageByModel(model, usage, run.modelUsage)) {
        if (!byModel[m]) {
          byModel[m] = { input_tokens: 0, output_tokens: 0, total_tokens: 0, totalCost: 0, runCount: 0, priced: Boolean(getModelPricing(m)) };
        }
        byModel[m].input_tokens += part.input_tokens || 0;
        byModel[m].output_tokens += part.output_tokens || 0;
        byModel[m].total_tokens += part.total_tokens || 0;
        byModel[m].totalCost += calculateCost(m, part).totalCost;
        byModel[m].runCount += 1;
      }

      // Per-day aggregation
      const day = (run.createdAt || "").slice(0, 10);
      if (day) {
        if (!byDay[day]) {
          byDay[day] = { input_tokens: 0, output_tokens: 0, total_tokens: 0, totalCost: 0, runCount: 0 };
        }
        byDay[day].input_tokens += usage.input_tokens || 0;
        byDay[day].output_tokens += usage.output_tokens || 0;
        byDay[day].total_tokens += usage.total_tokens || 0;
        byDay[day].totalCost += cost.totalCost;
        byDay[day].runCount += 1;
      }

      // Collect recent runs (already sorted newest-first from listRuns)
      if (recentRuns.length < 20) {
        recentRuns.push({
          id: run.id,
          title: run.title,
          topic: run.topic,
          model,
          createdAt: run.createdAt,
          status: run.status,
          tokenUsage: usage,
          cost: cost.totalCost,
          unpricedModels: cost.unpricedModels || []
        });
      }
    }

    // Round totals
    totals.totalCost = Math.round(totals.totalCost * 1_000_000) / 1_000_000;
    totals.unpricedModels = [...unpriced];
    for (const m of Object.values(byModel)) {
      m.totalCost = Math.round(m.totalCost * 1_000_000) / 1_000_000;
    }
    for (const d of Object.values(byDay)) {
      d.totalCost = Math.round(d.totalCost * 1_000_000) / 1_000_000;
    }

    res.json({ totals, byModel, byDay, recentRuns });
  } catch (error) {
    next(error);
  }
});

// A run may only draw on documents its caller may read. A missing document and
// someone else's get the same answer, so document IDs are not revealed.
async function assertDocumentsUsable(settings, req) {
  const ids = settings ? settings.documentIds : undefined;
  if (ids === undefined || ids === null) return;
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
    throw new AppError("settings.documentIds must be a list of document IDs.", 400);
  }
  for (const docId of ids) {
    validatePathParam(docId);
    let doc;
    try {
      doc = await documentService.getDocument(docId);
      assertDocOwner(doc, req);
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 404) {
        throw new AppError(`Document not found: ${docId}`, 404);
      }
      throw error;
    }
  }
}

// The provider an agent's calls go to. The coordinator's always go to the run's own.
function providerOf(agentId, agentConfig) {
  return (agentId !== "coordinator" && agentConfig && agentConfig.provider) || config.llmProvider;
}

// The coordinator writes last: with a model its provider does not have, the whole
// debate would be paid for and then fail. Checked before anything is saved or sent.
async function assertModelsUsable(settings) {
  const runModel = (settings && settings.model) || DEFAULT_MODEL;
  const wrongRun = wrongProviderModel(runModel, config.llmProvider);
  if (wrongRun) {
    throw new AppError(`Not started: ${wrongRun}. Change the model, or LLM_PROVIDER in .env.`, 400);
  }
  for (const agentId of [...getScientistAgentIds(), "coordinator"]) {
    const agentConfig = await store.loadAgentConfig(agentId);
    const wrong = agentConfig && agentConfig.model && wrongProviderModel(agentConfig.model, providerOf(agentId, agentConfig));
    if (wrong) {
      throw new AppError(`Not started: the model set for ${getAgent(agentId).name} cannot be used. ${wrong}. Change it, or clear it to use the default.`, 400);
    }
  }
}

router.post("/discussions", async (req, res, next) => {
  try {
    const valid = validateDiscussionRequest(req.body || {});
    const settings = req.body && req.body.settings ? req.body.settings : {};
    await assertDocumentsUsable(settings, req);
    await assertModelsUsable(settings);

    const run = await store.createRunRecord({
      topic: valid.topic,
      title: valid.title,
      rounds: valid.rounds,
      settings,
      userId: req.user ? req.user.id : null
    });
    // Kept on the run so that a branch of it goes on with the same stages.
    if (valid.stages) run.stages = valid.stages;

    run.metadata = {
      status: "running",
      medicalTopic: false,
      model: settings.model || DEFAULT_MODEL,
      tokenUsage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 }
    };
    await store.saveRun(run);

    startRun(run.id, orchestrator, {
      topic: valid.topic,
      title: valid.title,
      rounds: valid.rounds,
      stages: valid.stages || null,
      settings,
      existingRun: run,
      userId: req.user ? req.user.id : null
    });

    res.status(202).json({ runId: run.id });
  } catch (error) {
    next(error);
  }
});

router.get("/discussions/active", (req, res) => {
  const userId = config.requireAuth && req.user && !req.user.isAdmin ? req.user.id : undefined;
  res.json({ activeRunIds: getActiveRunIds(userId) });
});

router.delete("/discussions/:runId", (req, res) => {
  const { runId } = req.params;
  assertActiveRunOwner(runId, req);
  const cancelled = cancelRun(runId);
  if (cancelled === "finished") {
    return res.status(409).json({ error: "This run has already finished; there was nothing to cancel." });
  }
  if (!cancelled) {
    return res.status(404).json({ error: RUN_NOT_FOUND });
  }
  res.json({ ok: true, runId });
});

router.get("/discussions/:runId/stream", asyncRoute(async (req, res, next) => {
  const { runId } = req.params;
  assertActiveRunOwner(runId, req);
  const emitter = getRunEmitter(runId);

  const openStream = () => res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive"
  });
  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  if (!emitter) {
    // The run ended a while ago: say how, instead of leaving the browser guessing.
    let run = null;
    try { run = await store.loadRun(runId); } catch { /* unknown run */ }
    const status = run && run.metadata && run.metadata.status;
    if (!run || !["completed", "failed", "cancelled"].includes(status)) {
      return res.status(404).json({ error: RUN_NOT_FOUND });
    }
    try { assertRunOwner(run, req); } catch (error) { return next(error); }
    openStream();
    if (status === "failed") send("error", { message: run.metadata.error || "Discussion failed." });
    else if (status === "cancelled") send("run-cancelled", { runId });
    else send("run-complete", { runId, tokenUsage: run.metadata.tokenUsage || null });
    return res.end();
  }

  openStream();

  // The run may already have ended before this stream connected.
  const final = getRunFinal(runId);
  if (final) {
    send(final.event, final.data);
    return res.end();
  }

  const onTitleUpdate = (d) => send("title-update", d);
  const onResearchStart = (d) => send("research-start", d);
  const onResearchComplete = (d) => send("research-complete", d);
  const onRoundStart = (d) => send("round-start", d);
  const onAgentResponse = (d) => send("agent-response", d);
  const onAgentToken = (d) => send("agent-token", d);
  const onCoordinatorToken = (d) => send("coordinator-token", d);
  const onToolEvent = (d) => send("tool-event", d);
  const onAgentRetry = (d) => send("agent-retry", d);
  const onStreamRestart = (d) => send("stream-restart", d);
  const onRoundComplete = (d) => send("round-complete", d);
  const onRoundPaused = (d) => send("round-paused", d);
  const onRoundResumed = (d) => send("round-resumed", d);
  const onFinalReport = (d) => send("final-report", d);
  const onMemoryUpdateStart = (d) => send("memory-update-start", d);
  const onMemoryUpdateComplete = (d) => send("memory-update-complete", d);
  const onCompressionStart = (d) => send("compression-start", d);
  const onCompressionComplete = (d) => send("compression-complete", d);
  const onEvaluationStart = (d) => send("evaluation-start", d);
  const onEvaluationComplete = (d) => send("evaluation-complete", d);
  const onRunComplete = (d) => { send("run-complete", d); cleanup(); };
  const onRunCancelled = (d) => { send("run-cancelled", d); cleanup(); };
  const onError = (d) => { send("error", d); cleanup(); };

  emitter.on("title-update", onTitleUpdate);
  emitter.on("research-start", onResearchStart);
  emitter.on("research-complete", onResearchComplete);
  emitter.on("round-start", onRoundStart);
  emitter.on("agent-response", onAgentResponse);
  emitter.on("agent-token", onAgentToken);
  emitter.on("coordinator-token", onCoordinatorToken);
  emitter.on("tool-event", onToolEvent);
  emitter.on("agent-retry", onAgentRetry);
  emitter.on("stream-restart", onStreamRestart);
  emitter.on("round-complete", onRoundComplete);
  emitter.on("round-paused", onRoundPaused);
  emitter.on("round-resumed", onRoundResumed);
  emitter.on("final-report", onFinalReport);
  emitter.on("memory-update-start", onMemoryUpdateStart);
  emitter.on("memory-update-complete", onMemoryUpdateComplete);
  emitter.on("compression-start", onCompressionStart);
  emitter.on("compression-complete", onCompressionComplete);
  emitter.on("evaluation-start", onEvaluationStart);
  emitter.on("evaluation-complete", onEvaluationComplete);
  emitter.on("run-complete", onRunComplete);
  emitter.on("run-cancelled", onRunCancelled);
  emitter.on("run-error", onError);

  // Reconnect support: if run is paused, immediately notify client
  const pausedState = getPausedState(runId);
  if (pausedState && pausedState.isPaused) {
    send("round-paused", { round: pausedState.pausedAfterRound, nextRound: pausedState.pausedAfterRound + 1 });
  }

  let closed = false;
  function cleanup() {
    if (closed) return;
    closed = true;
    emitter.off("title-update", onTitleUpdate);
    emitter.off("research-start", onResearchStart);
    emitter.off("research-complete", onResearchComplete);
    emitter.off("round-start", onRoundStart);
    emitter.off("agent-response", onAgentResponse);
    emitter.off("agent-token", onAgentToken);
    emitter.off("coordinator-token", onCoordinatorToken);
    emitter.off("tool-event", onToolEvent);
    emitter.off("agent-retry", onAgentRetry);
    emitter.off("stream-restart", onStreamRestart);
    emitter.off("round-complete", onRoundComplete);
    emitter.off("round-paused", onRoundPaused);
    emitter.off("round-resumed", onRoundResumed);
    emitter.off("final-report", onFinalReport);
    emitter.off("memory-update-start", onMemoryUpdateStart);
    emitter.off("memory-update-complete", onMemoryUpdateComplete);
    emitter.off("compression-start", onCompressionStart);
    emitter.off("compression-complete", onCompressionComplete);
    emitter.off("evaluation-start", onEvaluationStart);
    emitter.off("evaluation-complete", onEvaluationComplete);
    emitter.off("run-complete", onRunComplete);
    emitter.off("run-cancelled", onRunCancelled);
    emitter.off("run-error", onError);
    res.end();
  }

  req.on("close", cleanup);
}));

router.post("/discussions/:runId/input", (req, res) => {
  assertActiveRunOwner(req.params.runId, req);
  const userInput = typeof req.body.input === "string" ? req.body.input.trim() : "";
  if (!userInput) return res.status(400).json({ error: "Input text is required." });
  const resumed = resumeRun(req.params.runId, userInput);
  if (!resumed) return res.status(404).json({ error: "Run not found or not paused." });
  res.json({ ok: true });
});

// Writing to an agent that does not exist used to create a half-made agent
// folder, which then broke every run after the next start.
async function assertAgentExists(agentId) {
  try {
    await store.loadAgent(agentId);
  } catch {
    throw new AppError("Agent not found.", 404);
  }
}

// Names one exact text of an agent's memory. An editor sends back the version it
// loaded, so that a save does not wipe out lines a run has added since.
function memoryVersion(memory) {
  return createHash("sha256").update(memory || "").digest("hex").slice(0, 16);
}

const MEMORY_CHANGED = "Not saved: this agent's memory has changed since you opened it (a finished discussion adds to it). Load the current memory, then make your edit again.";

router.get("/agents", async (_req, res, next) => {
  try {
    const ids = await store.listAgents();
    const agents = [];

    for (const id of ids) {
      const meta = getAgent(id);
      const memory = await store.readAgentMemory(id);
      agents.push({
        id,
        name: meta ? meta.name : id,
        purpose: meta ? meta.purpose : "",
        memory,
        memoryVersion: memoryVersion(memory)
      });
    }

    agents.sort((a, b) => a.name.localeCompare(b.name));
    res.json({ agents, roster: AGENTS });
  } catch (error) {
    next(error);
  }
});

router.get("/agents/:agentId/memory", async (req, res, next) => {
  try {
    validatePathParam(req.params.agentId);
    const memory = await store.readAgentMemory(req.params.agentId);
    res.json({ agentId: req.params.agentId, memory, version: memoryVersion(memory) });
  } catch (error) {
    next(error);
  }
});

router.put("/agents/:agentId/memory", requireAdminIfAuth, async (req, res, next) => {
  try {
    validatePathParam(req.params.agentId);
    await assertAgentExists(req.params.agentId);
    // A missing or non-text memory would empty it: refuse, and leave it as it is.
    if (typeof req.body.memory !== "string") throw new AppError("Memory must be text.", 400);
    const memory = req.body.memory;
    // `version` is optional: a caller that sends none replaces whatever is there.
    const version = textField(req.body.version, "Version");
    const assertUnchanged = (current) => {
      if (version && memoryVersion(current) !== version) throw new AppError(MEMORY_CHANGED, 409);
    };
    assertUnchanged(await store.readAgentMemory(req.params.agentId));
    await snapshotService.createSnapshot(req.params.agentId, { label: "pre-edit" });
    if (version) {
      // Checked again as it is written: a run may have added lines just now.
      await store.updateAgentMemory(req.params.agentId, (current) => {
        assertUnchanged(current);
        return memory;
      });
    } else {
      await store.writeAgentMemory(req.params.agentId, memory);
    }
    // The edit is saved. Index it for recall without making the user wait; until
    // that is done (or if it fails) runs use the whole memory.
    indexAgentMemory({ store, embeddingService, agentId: req.params.agentId });
    res.json({ ok: true, version: memoryVersion(memory) });
  } catch (error) {
    next(error);
  }
});

router.get("/agents/:agentId/insights", async (req, res, next) => {
  try {
    validatePathParam(req.params.agentId);
    const { analyzeMemory } = require("../services/memoryAnalyzer");
    const memory = await store.readAgentMemory(req.params.agentId);
    const insights = analyzeMemory(memory);
    insights.sessionCount = await store.countAgentSessions(req.params.agentId);
    res.json({ agentId: req.params.agentId, insights });
  } catch (error) {
    next(error);
  }
});

router.post("/agents/:agentId/reindex-memory", requireAdminIfAuth, async (req, res, next) => {
  try {
    validatePathParam(req.params.agentId);
    if (!embeddingService.isAvailable()) {
      throw new AppError("Embedding service not available (no OpenAI API key).", 400);
    }
    const result = await indexAgentMemory({ store, embeddingService, agentId: req.params.agentId });
    if (!result.indexed) {
      throw new AppError(`The memory could not be indexed: ${result.reason}. Runs use the whole memory until it is.`, 502);
    }
    res.json({ ok: true, chunks: result.chunks });
  } catch (error) {
    next(error);
  }
});

router.post("/agents/:agentId/prune-memory", requireAdminIfAuth, async (req, res, next) => {
  try {
    validatePathParam(req.params.agentId);
    const maxSections = req.body && req.body.maxSections ? Number(req.body.maxSections) : config.memoryPrune.maxSections;
    const keepRecent = req.body && req.body.keepRecent ? Number(req.body.keepRecent) : config.memoryPrune.keepRecent;
    const dryRun = req.body && req.body.dryRun === true;
    const result = await memoryPruner.pruneAgentMemory(req.params.agentId, { maxSections, keepRecent, dryRun });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.get("/agents/:agentId/config", async (req, res, next) => {
  try {
    validatePathParam(req.params.agentId);
    await assertAgentExists(req.params.agentId);
    const agent = await store.loadAgent(req.params.agentId);
    res.json({ agent });
  } catch (error) {
    next(error);
  }
});

router.post("/agents", requireAdminIfAuth, async (req, res, next) => {
  try {
    const name = textField(req.body.name, "Agent name");
    if (!name) throw new AppError("Agent name is required.", 400);

    const agentId = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (!agentId) throw new AppError("Invalid agent name.", 400);
    // All checked before anything is saved, so a refused agent is not half made.
    for (const [field, label] of [["identity", "Identity"], ["system", "System prompt"], ["memory", "Memory"]]) {
      textField(req.body[field], label);
    }
    const purpose = textField(req.body.purpose, "Purpose");
    const model = textField(req.body.model, "Model");
    const wrong = wrongProviderModel(model, config.llmProvider);
    if (wrong) throw new AppError(`Not created: ${wrong}.`, 400);

    const builtInIds = DEFAULT_AGENTS.map((a) => a.id);
    if (builtInIds.includes(agentId)) throw new AppError("Cannot overwrite built-in agents.", 400);
    // Different names can give the same ID ("Stats Expert", "stats expert!").
    // Creating over an agent would wipe its memory.
    if (getAgent(agentId) || (await store.listAgents()).some((id) => id.toLowerCase() === agentId)) {
      throw new AppError(`An agent with the ID "${agentId}" already exists. Choose another name, or delete that agent first.`, 409);
    }

    await store.createAgent(agentId, {
      identity: req.body.identity || `# ${name}\n`,
      system: req.body.system || `You are the ${name} agent.\n`,
      memory: req.body.memory || "# Memory\n"
    });

    if (model) {
      await store.saveAgentConfig(agentId, { model });
    }

    const agentDef = {
      id: agentId,
      name,
      shortName: name.split(" ").pop(),
      purpose: purpose || "Custom agent",
      color: "var(--agent-custom)"
    };
    addAgent(agentDef);

    res.status(201).json({ ok: true, agentId, agent: agentDef });
  } catch (error) {
    next(error);
  }
});

router.delete("/agents/:agentId", requireAdminIfAuth, async (req, res, next) => {
  try {
    validatePathParam(req.params.agentId);
    const builtInIds = DEFAULT_AGENTS.map((a) => a.id);
    if (builtInIds.includes(req.params.agentId)) {
      return res.status(400).json({ error: "Cannot delete built-in agents." });
    }
    const known = (await store.listAgents()).includes(req.params.agentId);
    if (!known && !getAgent(req.params.agentId)) {
      throw new AppError("Agent not found.", 404);
    }
    removeAgent(req.params.agentId);
    // Remove its stored files too, or it comes back at the next start.
    await store.deleteAgent(req.params.agentId);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

router.put("/agents/:agentId/config", requireAdminIfAuth, async (req, res, next) => {
  try {
    validatePathParam(req.params.agentId);
    const agentId = req.params.agentId;
    await assertAgentExists(agentId);
    // Only the model is saved here. Anything else is refused, not dropped in silence.
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const others = Object.keys(body).filter((key) => key !== "model");
    if (others.length > 0 || body.model === undefined) {
      const problem = others.length > 0 ? `this request cannot change ${others.join(", ")}` : "the request names no model";
      throw new AppError(`Nothing was saved: ${problem}. Send only "model" (empty text clears it). An agent's identity and system prompt are set when it is created.`, 400);
    }
    // Empty clears the override; anything that is not text is refused.
    const model = textField(body.model, "Model");
    const { model: _previous, ...kept } = (await store.loadAgentConfig(agentId)) || {};
    const wrong = wrongProviderModel(model, providerOf(agentId, kept));
    if (wrong) throw new AppError(`Not saved: ${wrong}.`, 400);
    const agentConfig = model ? { ...kept, model } : kept;
    await store.saveAgentConfig(agentId, agentConfig);
    res.json({ ok: true, config: agentConfig });
  } catch (error) {
    next(error);
  }
});

router.post("/agents/:agentId/snapshot", requireAdminIfAuth, async (req, res, next) => {
  try {
    validatePathParam(req.params.agentId);
    await assertAgentExists(req.params.agentId);
    const label = req.body && typeof req.body.label === "string" ? req.body.label.trim() : undefined;
    const snapshot = await snapshotService.createSnapshot(req.params.agentId, { label });
    res.status(201).json({ snapshot: { id: snapshot.id, label: snapshot.label, createdAt: snapshot.createdAt } });
  } catch (error) {
    next(error);
  }
});

router.get("/agents/:agentId/snapshots", async (req, res, next) => {
  try {
    validatePathParam(req.params.agentId);
    const snapshots = await snapshotService.listSnapshots(req.params.agentId);
    res.json({ snapshots });
  } catch (error) {
    next(error);
  }
});

router.post("/agents/:agentId/restore/:snapshotId", requireAdminIfAuth, async (req, res, next) => {
  try {
    validatePathParam(req.params.agentId);
    validatePathParam(req.params.snapshotId);
    const restored = await snapshotService.restoreSnapshot(req.params.agentId, req.params.snapshotId);
    indexAgentMemory({ store, embeddingService, agentId: req.params.agentId });
    res.json({ ok: true, restoredFrom: restored.id });
  } catch (error) {
    next(error);
  }
});

router.get("/runs/:runId/export/md", async (req, res, next) => {
  try {
    validatePathParam(req.params.runId);
    const run = await store.loadRun(req.params.runId);
    assertRunOwner(run, req);
    const markdown = buildMarkdownExport(run);
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${run.id}.md"`);
    res.send(markdown);
  } catch (error) {
    next(error);
  }
});

router.get("/runs/:runId/export/html", async (req, res, next) => {
  try {
    validatePathParam(req.params.runId);
    const run = await store.loadRun(req.params.runId);
    assertRunOwner(run, req);
    const html = buildHtmlExport(run);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${run.id}.html"`);
    res.send(html);
  } catch (error) {
    next(error);
  }
});

router.post("/runs/:runId/branch", async (req, res, next) => {
  try {
    validatePathParam(req.params.runId);
    const afterRound = Number(req.body.round);
    if (!Number.isInteger(afterRound) || afterRound < 1) {
      throw new AppError("Valid round number is required.", 400);
    }

    const sourceRun = await store.loadRun(req.params.runId);
    assertRunOwner(sourceRun, req);
    const maxRound = Math.max(0, ...(sourceRun.roundMessages || []).map((r) => r.round));
    if (afterRound > maxRound) {
      throw new AppError(`Round ${afterRound} does not exist in this run.`, 400);
    }
    if (afterRound >= sourceRun.rounds) {
      throw new AppError(`Round ${afterRound} is the last round of this run, so nothing would follow it. Branch from an earlier round.`, 400);
    }

    // Checked before anything is saved: a refused branch leaves no run behind.
    const branchSettings = req.body.settings || sourceRun.settings || {};
    await assertDocumentsUsable(branchSettings, req);
    await assertModelsUsable(branchSettings);

    const newRun = await store.cloneRunUpToRound(req.params.runId, afterRound);
    // Stages saved by v0.1.24 or earlier may end without the report stage: the branch gets it.
    if (newRun.stages && newRun.stages.length > 0 && !endsWithReport(newRun.stages)) {
      newRun.stages = [...newRun.stages.slice(0, -1), { name: FINAL_STAGE, instruction: "" }];
    }
    newRun.metadata = {
      status: "running",
      medicalTopic: false,
      model: (sourceRun.metadata && sourceRun.metadata.model) || DEFAULT_MODEL,
      tokenUsage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 }
    };
    await store.saveRun(newRun);

    startRun(newRun.id, orchestrator, {
      topic: sourceRun.topic,
      title: newRun.title,
      rounds: sourceRun.rounds,
      stages: newRun.stages || null,
      settings: branchSettings,
      existingRun: newRun,
      startRound: afterRound + 1,
      userId: req.user ? req.user.id : null
    });

    res.status(202).json({ runId: newRun.id });
  } catch (error) {
    next(error);
  }
});

router.get("/runs/:runId/annotations", async (req, res, next) => {
  try {
    validatePathParam(req.params.runId);
    assertRunOwner(await store.loadRun(req.params.runId), req);
    const data = await store.loadAnnotations(req.params.runId);
    res.json(data);
  } catch (error) {
    next(error);
  }
});

router.post("/runs/:runId/annotations", async (req, res, next) => {
  try {
    validatePathParam(req.params.runId);
    assertRunOwner(await store.loadRun(req.params.runId), req);
    const text = textField(req.body.text, "Annotation text");
    if (!text) throw new AppError("Annotation text is required.", 400);

    const round = req.body.round;
    const agentId = req.body.agentId || null;
    const annotation = {
      id: `ann-${randomUUID().slice(0, 8)}`,
      round: round != null ? Number(round) : null,
      agentId,
      text,
      timestamp: new Date().toISOString()
    };
    await store.updateAnnotations(req.params.runId, (data) => ({ ...data, annotations: [...data.annotations, annotation] }));
    res.status(201).json({ annotation });
  } catch (error) {
    next(error);
  }
});

router.delete("/runs/:runId/annotations/:annotationId", async (req, res, next) => {
  try {
    validatePathParam(req.params.runId);
    assertRunOwner(await store.loadRun(req.params.runId), req);
    const removed = await store.updateAnnotations(req.params.runId, (data) => {
      const annotations = data.annotations.filter((a) => a.id !== req.params.annotationId);
      return annotations.length < data.annotations.length ? { ...data, annotations } : null;
    });
    if (!removed) {
      return res.status(404).json({ error: "Annotation not found." });
    }
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

router.get("/runs/:runId/evaluation", async (req, res, next) => {
  try {
    validatePathParam(req.params.runId);
    const run = await store.loadRun(req.params.runId);
    assertRunOwner(run, req);
    const graph = (run.metadata && run.metadata.argumentGraph) || { nodes: [], edges: [] };
    const metrics = (run.metadata && run.metadata.evaluationMetrics) || null;
    res.json({ graph, metrics });
  } catch (error) {
    next(error);
  }
});

// An evaluation takes a while. A run deleted meanwhile must stay deleted.
async function saveEvaluated(run) {
  if (!(await store.saveRun(run, { onlyIfStored: true }))) {
    throw new AppError("This run was deleted while it was being evaluated, so nothing was saved.", 404);
  }
}

router.post("/runs/:runId/evaluate", async (req, res, next) => {
  try {
    validatePathParam(req.params.runId);
    const run = await store.loadRun(req.params.runId);
    assertRunOwner(run, req);
    if (!run.metadata || run.metadata.status !== "completed") {
      throw new AppError("Can only evaluate completed runs.", 400);
    }
    const { extractClaims } = require("../services/claimExtractor");
    const { buildArgumentGraph, computeMetrics } = require("../services/graphBuilder");
    const override = run.settings || {};
    // These are model calls too: add them to the run's tokens, so its cost counts them.
    if (!run.metadata.tokenUsage) run.metadata.tokenUsage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
    // The server may use another model now than when the run was made.
    const countUsage = (usage, model) => {
      accumulateUsage(run.metadata.tokenUsage, usage);
      countOtherModelUsage(run.metadata, model, usage);
    };
    const notes = [];
    const claims = await extractClaims(run, llmService, override, countUsage, null, notes);
    const graph = await buildArgumentGraph(claims, llmService, override, countUsage, notes);
    const metrics = { ...computeMetrics(graph, run), notes };
    // A re-run whose model calls failed must not replace an evaluation that worked.
    const saved = run.metadata.argumentGraph || {};
    const lostClaims = claims.length === 0 && notes.length > 0 && (saved.nodes || []).length > 0;
    const lostLinks = graph.linksMeasured === false && (saved.edges || []).length > 0;
    if (lostClaims || lostLinks) {
      await saveEvaluated(run); // the tokens of the calls that did answer
      const reasons = notes.filter((note) => !note.startsWith("The scores use "));
      throw new AppError(`The evaluation failed, so the saved one was kept. ${reasons.join(" ")}`, 502);
    }
    run.metadata.argumentGraph = graph;
    run.metadata.evaluationMetrics = metrics;
    await saveEvaluated(run);
    res.json({ graph, metrics });
  } catch (error) {
    next(error);
  }
});

router.get("/templates", async (req, res, next) => {
  try {
    const userId = config.requireAuth && req.user && !req.user.isAdmin ? req.user.id : undefined;
    const templates = await store.listTemplates({ userId });
    res.json({ templates });
  } catch (error) {
    next(error);
  }
});

router.post("/templates", async (req, res, next) => {
  try {
    const name = textField(req.body.name, "Template name");
    if (!name) throw new AppError("Template name is required.", 400);
    const topic = textField(req.body.topic, "Template topic");
    const rounds = req.body.rounds === undefined || req.body.rounds === null ? 4 : req.body.rounds;
    if (typeof rounds !== "number" || !Number.isInteger(rounds) || rounds < 2 || rounds > 8) {
      throw new AppError("Rounds must be an integer between 2 and 8.", 400);
    }
    const stages = req.body.stages || null;
    if (stages !== null && !Array.isArray(stages)) throw new AppError("Stages must be a list.", 400);
    const settings = req.body.settings || {};
    if (typeof settings !== "object" || Array.isArray(settings)) throw new AppError("Settings must be an object.", 400);
    const template = await store.saveTemplate({
      name,
      topic,
      rounds,
      stages,
      settings,
      userId: req.user ? req.user.id : null,
      shared: req.body.shared === true
    });
    res.status(201).json({ template });
  } catch (error) {
    next(error);
  }
});

router.put("/templates/:templateId/share", async (req, res, next) => {
  try {
    validatePathParam(req.params.templateId);
    const tmpl = await store.loadTemplate(req.params.templateId);
    if (config.requireAuth && req.user && !req.user.isAdmin && tmpl.userId && tmpl.userId !== req.user.id) {
      throw new AppError("Not found.", 404);
    }
    tmpl.shared = req.body.shared !== false;
    await store.updateTemplate(req.params.templateId, tmpl);
    // Some templates are listed for everyone whether they are shared or not.
    const openBecause = !config.requireAuth ? "login is off" : !tmpl.userId ? "it has no owner" : null;
    res.json({ ok: true, shared: tmpl.shared, openBecause });
  } catch (error) {
    next(error);
  }
});

router.delete("/templates/:templateId", async (req, res, next) => {
  try {
    validatePathParam(req.params.templateId);
    const tmpl = await store.loadTemplate(req.params.templateId);
    if (config.requireAuth && req.user && !req.user.isAdmin && tmpl.userId && tmpl.userId !== req.user.id) {
      throw new AppError("Not found.", 404);
    }
    await store.deleteTemplate(req.params.templateId);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// ── Documents ──

router.post("/documents/upload", upload.single("file"), async (req, res, next) => {
  try {
    const metadata = { title: req.body?.title, userId: req.user ? req.user.id : null };
    const result = await documentService.ingestUpload(req.file, metadata);
    res.status(201).json(result);
  } catch (error) {
    next(error);
  }
});

router.post("/documents/arxiv", async (req, res, next) => {
  try {
    const { arxivId } = req.body;
    const result = await documentService.ingestArxiv(arxivId, { userId: req.user ? req.user.id : null });
    res.status(201).json(result);
  } catch (error) {
    next(error);
  }
});

router.get("/documents", async (req, res, next) => {
  try {
    const userId = config.requireAuth && req.user && !req.user.isAdmin ? req.user.id : undefined;
    const docs = await documentService.listDocuments({ userId });
    res.json({ documents: docs });
  } catch (error) {
    next(error);
  }
});

function assertDocOwner(doc, req) {
  if (!config.requireAuth || !req.user) return;
  if (req.user.isAdmin) return;
  if (doc.userId && doc.userId !== req.user.id) {
    throw new AppError("Not found.", 404);
  }
}

router.get("/documents/:docId", async (req, res, next) => {
  try {
    validatePathParam(req.params.docId);
    const doc = await documentService.getDocument(req.params.docId);
    assertDocOwner(doc, req);
    res.json(doc);
  } catch (error) {
    next(error);
  }
});

router.delete("/documents/:docId", async (req, res, next) => {
  try {
    validatePathParam(req.params.docId);
    const doc = await documentService.getDocument(req.params.docId);
    assertDocOwner(doc, req);
    await documentService.deleteDocument(req.params.docId);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

router.use((req, res) => {
  res.status(404).json({ error: "No such API endpoint.", requestId: req.id });
});

async function initializeStore() {
  await store.migrateMetaFiles();
  if (config.storageBackend === "sqlite") await ensureAgentsInStore(store);
  return store.recoverStaleRuns();
}

router.initializeStore = initializeStore;
router.shutdownStore = function () {
  if (typeof store.close === "function") store.close();
};
module.exports = router;
