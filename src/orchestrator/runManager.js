const { EventEmitter } = require("events");
const { logger } = require("../utils/logger");

const activeRuns = new Map();

function startRun(runId, orchestrator, params) {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(30);
  // A stray "error" event with no listener would crash the whole server.
  emitter.on("error", (err) => logger.warn("Run emitter error", { runId, message: err && err.message }));
  let cancelled = false;
  const checkCancelled = () => cancelled;
  // Cancelling also aborts the model request that is in flight.
  const abortController = new AbortController();

  // Interactive input channel
  let inputResolver = null;
  const waitForInput = () => new Promise((resolve) => { inputResolver = resolve; });
  const provideInput = (input) => {
    if (inputResolver) {
      inputResolver(input);
      inputResolver = null;
    }
  };

  // Remember how the run ended, so a stream that connects late still hears it.
  const remember = (event) => (data) => { const e = activeRuns.get(runId); if (e) e.final = { event, data }; };
  emitter.on("run-complete", remember("run-complete"));
  emitter.on("run-cancelled", remember("run-cancelled"));
  emitter.on("run-error", remember("error"));

  const promise = orchestrator
    .runDiscussion({ ...params, emitter, checkCancelled, waitForInput, signal: abortController.signal })
    .catch((error) => {
      logger.error("Run failed", { runId, message: error.message });
      // Report once: the orchestrator has usually reported it already.
      if (!error.reportedToEmitter) emitter.emit("run-error", { message: error.message });
    })
    .finally(() => {
      // The entry stays 30 seconds so a late stream still hears how the run
      // ended, but it no longer counts as active.
      entry.finished = true;
      // unref: this tidy-up timer should not keep a finished process alive.
      // Only remove this run's own entry: the same run id may have been started
      // again (continued) in the meantime.
      setTimeout(() => { if (activeRuns.get(runId) === entry) activeRuns.delete(runId); }, 30000).unref();
    });

  const entry = {
    finished: false,
    emitter,
    promise,
    userId: params.userId || null,
    isPaused: false,
    pausedAfterRound: null,
    cancel() {
      cancelled = true;
      abortController.abort();
      provideInput("");
    },
    provideInput
  };
  // Delete first so a continued run moves to the end (newest) of the list.
  activeRuns.delete(runId);
  activeRuns.set(runId, entry);

  return emitter;
}

// true when the run was cancelled; "finished" when it had already ended (its
// entry is kept a short while after); false when there is no such run.
function cancelRun(runId) {
  const entry = activeRuns.get(runId);
  if (!entry) return false;
  if (entry.finished) return "finished";
  entry.cancel();
  return true;
}

function getRunFinal(runId) {
  const entry = activeRuns.get(runId);
  return entry ? entry.final || null : null;
}

function getRunEmitter(runId) {
  const entry = activeRuns.get(runId);
  return entry ? entry.emitter : null;
}

function resumeRun(runId, userInput) {
  const entry = activeRuns.get(runId);
  if (!entry || !entry.isPaused) return false;
  entry.isPaused = false;
  entry.pausedAfterRound = null;
  entry.provideInput(userInput || "");
  return true;
}

function setPaused(runId, round) {
  const entry = activeRuns.get(runId);
  if (entry) {
    entry.isPaused = true;
    entry.pausedAfterRound = round;
  }
}

function getPausedState(runId) {
  const entry = activeRuns.get(runId);
  if (!entry) return null;
  return { isPaused: entry.isPaused, pausedAfterRound: entry.pausedAfterRound };
}

// Runs still running (finished ones linger 30 seconds for late streams but are
// left out), newest first, so a reloaded page reattaches to the latest run.
function getActiveRunIds(userId) {
  return [...activeRuns.entries()]
    .filter(([, entry]) => !entry.finished && (!userId || entry.userId === userId))
    .map(([id]) => id)
    .reverse();
}

function getActiveRunUserId(runId) {
  const entry = activeRuns.get(runId);
  return entry ? entry.userId : null;
}

function shutdownAll() {
  for (const [runId, entry] of activeRuns) {
    entry.cancel();
    logger.info("Cancelled run during shutdown", { runId });
  }
}

module.exports = { startRun, cancelRun, resumeRun, setPaused, getPausedState, getRunEmitter, getRunFinal, getActiveRunIds, getActiveRunUserId, shutdownAll };
