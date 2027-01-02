import { get } from "svelte/store";
import {
  activeRunId, currentRun, currentModel, liveTokens, liveModelUsage, liveTitle,
  sseRounds, sseFinalReport, sseIsPaused, ssePausedRound,
  sseResearchSources, statusText, agents
} from "../stores.js";
import { api } from "./api.js";
import { addUsage, usageTotals } from "./costs.js";
import { loadHistory } from "./history.js";
import { addToast } from "./toastManager.js";
import { forgetMyRun, mergeFinishedRounds } from "./runSession.js";
import { evaluationDoneMessage, researchFailedMessage } from "./utils.js";

let eventSource = null;

export function connectSSE(runId) {
  closeSSE();

  const source = new EventSource(`/api/discussions/${encodeURIComponent(runId)}/stream`);
  eventSource = source;

  source.addEventListener("title-update", (e) => {
    try {
      const data = JSON.parse(e.data);
      if (data.title) {
        currentRun.update((r) => r ? { ...r, title: data.title } : r);
        liveTitle.set(data.title);
      }
    } catch { /* ignore */ }
  });

  source.addEventListener("research-start", () => {
    statusText.set("Searching sources...");
  });

  source.addEventListener("research-complete", (e) => {
    try {
      const data = JSON.parse(e.data);
      if (data.error) addToast(researchFailedMessage(data.error), "warning");
      if (data.sourceCount > 0) addToast(`Found ${data.sourceCount} research sources.`);
      if (data.sources && data.sources.length > 0) sseResearchSources.set(data.sources);
    } catch { /* ignore */ }
  });

  source.addEventListener("agent-retry", (e) => {
    try {
      const data = JSON.parse(e.data);
      addToast(`Retrying ${data.agentName} (attempt ${data.attempt}/${data.maxRetries})...`, "warning");
    } catch { /* ignore */ }
  });

  source.addEventListener("round-start", (e) => {
    try {
      const data = JSON.parse(e.data);
      sseRounds.update((rounds) => [
        ...rounds,
        { round: data.round, stage: data.stage, coordinatorPrompt: data.coordinatorPrompt || "", userInput: data.userInput || "", messages: [] }
      ]);
      statusText.set(`Round ${data.round}: ${data.stage}`);
    } catch { /* ignore */ }
  });

  source.addEventListener("agent-token", (e) => {
    try {
      const data = JSON.parse(e.data);
      sseRounds.update((rounds) => {
        const updated = [...rounds];
        const currentRound = findOrAddRound(updated, data.round);
        let msg = currentRound.messages.find((m) => m.agentId === data.agentId && m._streaming);
        if (!msg) {
          msg = {
            agentId: data.agentId,
            agentName: data.agentName || data.agentId,
            content: "",
            _streaming: true,
            timestamp: new Date().toISOString()
          };
          currentRound.messages = [...currentRound.messages, msg];
        }
        msg.content += data.token;
        return updated;
      });
    } catch { /* ignore */ }
  });

  // A try failed part-way and starts again: drop its text, so it is not shown twice.
  source.addEventListener("stream-restart", (e) => {
    try {
      const data = JSON.parse(e.data);
      if (data.agentId === "coordinator") {
        sseFinalReport.set("");
        return;
      }
      sseRounds.update((rounds) => {
        const updated = [...rounds];
        const currentRound = updated.find((r) => r.round === data.round);
        const msg = currentRound && currentRound.messages.find((m) => m.agentId === data.agentId && m._streaming);
        if (msg) msg.content = "";
        return updated;
      });
    } catch { /* ignore */ }
  });

  source.addEventListener("agent-response", (e) => {
    try {
      const data = JSON.parse(e.data);
      sseRounds.update((rounds) => {
        const updated = [...rounds];
        const currentRound = findOrAddRound(updated, data.round);
        const idx = currentRound.messages.findIndex((m) => m.agentId === data.agentId && m._streaming);
        const finalized = {
          agentId: data.agentId,
          agentName: data.agentName || data.agentId,
          content: data.content || "",
          timestamp: data.timestamp,
          tokenUsage: data.tokenUsage,
          cutOff: data.cutOff || null,
          _streaming: false
        };
        if (idx >= 0) {
          currentRound.messages[idx] = finalized;
        } else {
          currentRound.messages = [...currentRound.messages, finalized];
        }
        return updated;
      });
      // The server sends the run's totals so far, split by model, so the live
      // cost counts each call at the price of the model that served it.
      if (data.runTokenUsage) {
        liveTokens.set(usageTotals(data.runTokenUsage));
        liveModelUsage.set(data.runModelUsage || {});
      } else if (data.tokenUsage) {
        liveTokens.update((t) => addUsage(t, data.tokenUsage));
      }
      if (data.runModel) currentModel.set(data.runModel);
    } catch { /* ignore */ }
  });

  source.addEventListener("coordinator-token", (e) => {
    try {
      const data = JSON.parse(e.data);
      sseFinalReport.update((text) => text + data.token);
    } catch { /* ignore */ }
  });

  source.addEventListener("tool-event", (e) => {
    try {
      const data = JSON.parse(e.data);
      if (data.sources && data.sources.length > 0) {
        sseResearchSources.update((existing) => {
          const seen = new Set(existing.map((s) => s.url));
          const newSources = data.sources
            .filter((s) => s.url && !seen.has(s.url))
            .map((s) => ({ ...s, agentId: data.agentId, agentName: data.agentName, round: data.round }));
          return [...existing, ...newSources];
        });
      }
    } catch { /* ignore */ }
  });

  source.addEventListener("final-report", (e) => {
    try {
      const data = JSON.parse(e.data);
      sseFinalReport.set(data.report || "");
      if (data.tokenUsage) {
        liveTokens.set(usageTotals(data.tokenUsage));
      }
      if (data.runModelUsage) liveModelUsage.set(data.runModelUsage);
      if (data.runModel) currentModel.set(data.runModel);
    } catch { /* ignore */ }
  });

  source.addEventListener("round-paused", (e) => {
    try {
      const data = JSON.parse(e.data);
      sseIsPaused.set(true);
      ssePausedRound.set(data.round);
      statusText.set(`Paused after round ${data.round} — waiting for input`);
    } catch { /* ignore */ }
  });

  source.addEventListener("round-resumed", (e) => {
    try {
      const data = JSON.parse(e.data);
      sseIsPaused.set(false);
      ssePausedRound.set(null);
      addToast(`Round ${data.round} resuming${data.userInput ? " with your input" : ""}.`);
    } catch { /* ignore */ }
  });

  source.addEventListener("compression-start", () => {
    statusText.set("Compressing context...");
  });

  source.addEventListener("compression-complete", () => {
    addToast("Context compressed.");
  });

  source.addEventListener("evaluation-start", () => {
    statusText.set("Evaluating discussion...");
  });

  source.addEventListener("evaluation-complete", (e) => {
    try {
      const data = JSON.parse(e.data);
      currentRun.update((r) => {
        if (!r) return r;
        const metadata = { ...(r.metadata || {}) };
        if (data.metrics) metadata.evaluationMetrics = data.metrics;
        if (data.graph) metadata.argumentGraph = data.graph;
        return { ...r, metadata };
      });
      addToast(evaluationDoneMessage(data.metrics));
    } catch { /* ignore */ }
  });

  source.addEventListener("memory-update-start", () => {
    statusText.set("Updating agent memories...");
  });

  source.addEventListener("memory-update-complete", (e) => {
    try {
      // The server says which memories changed; a failure stays up longer.
      const data = JSON.parse(e.data);
      addToast(data.message || "Memory update finished.", data.failed && data.failed.length > 0 ? "error" : "info");
    } catch { /* ignore */ }
  });

  source.addEventListener("run-complete", async (e) => {
    // The server ends the stream right after this event. Close our side first:
    // otherwise the browser reports the ended stream as an error while the run
    // is being fetched below, and a finished run shows "failed or connection lost".
    source.close();
    forgetMyRun();
    let cutOffCount = 0;
    try {
      const data = JSON.parse(e.data);
      if (data.tokenUsage) {
        liveTokens.set(usageTotals(data.tokenUsage));
      }
      // Fetch full run to replace SSE-accumulated state
      const result = await api.getRun(runId);
      currentRun.set(result.run);
      cutOffCount = (result.run.metadata?.cutOffs || []).length;
    } catch { /* ignore */ }
    finishRun();
    if (cutOffCount > 0) addToast("The discussion ended, but not every reply is complete. See the note on the run.", "warning");
    else addToast("Discussion completed.");
    refreshHistory();
    refreshAgents();
  });

  source.addEventListener("run-cancelled", () => {
    forgetMyRun();
    finishRun();
    addToast("Discussion cancelled.");
    refreshHistory();
    refreshAgents();
  });

  source.addEventListener("error", async (e) => {
    try {
      const data = JSON.parse(e.data);
      forgetMyRun(); // the server said the run failed
      addToast(data.message || "Discussion failed.", "error");
    } catch {
      // The connection dropped (a reload does this too): the run may still be
      // going, and a reload reattaches to it.
      addToast("Discussion failed or connection lost.", "error");
    }
    finishRun();
    refreshHistory();
    refreshAgents();
    // Show the failed run, so its reason stays on the page after the notice has gone.
    try {
      const result = await api.getRun(runId);
      if (result && result.run && !get(activeRunId)) currentRun.set(result.run);
    } catch { /* the notice above is all we have */ }
  });
}

// The stream only carries what happens from now on. After a reload, or when a
// branch starts, this shows what the run has already saved: its title, finished
// rounds and tokens so far.
export async function showSavedPart(runId) {
  try {
    const saved = (await api.getRun(runId)).run;
    if (!saved || get(activeRunId) !== runId) return;
    sseRounds.update((live) => mergeFinishedRounds(saved.roundMessages, live));
    liveTitle.set(saved.title || saved.topic || "");
    if (!get(currentModel)) currentModel.set(saved.metadata?.model || "");
    // A reply that came in meanwhile brought newer totals: keep those.
    if (!(get(liveTokens).total_tokens > 0) && saved.metadata?.tokenUsage) {
      liveTokens.set(usageTotals(saved.metadata.tokenUsage));
      liveModelUsage.set(saved.metadata.modelUsage || {});
    }
  } catch {
    // The rounds still to come are shown as they arrive
  }
}

export function closeSSE() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
}

// The round with this number, added (as "in progress") when the page joined the
// run after that round had started.
function findOrAddRound(rounds, number) {
  let round = rounds.find((r) => r.round === number);
  if (!round) {
    round = { round: number, stage: "in progress", coordinatorPrompt: "", messages: [] };
    rounds.push(round);
    rounds.sort((a, b) => a.round - b.round);
  }
  return round;
}

function finishRun() {
  closeSSE();
  activeRunId.set(null);
  sseRounds.set([]);
  sseFinalReport.set("");
  sseIsPaused.set(false);
  ssePausedRound.set(null);
  sseResearchSources.set([]);
  statusText.set("Idle");
}

// A run adds to the agents' memory: fetch it again for the memory box.
async function refreshAgents() {
  try {
    const data = await api.getAgents();
    agents.set(data.agents || []);
  } catch { /* ignore */ }
}

async function refreshHistory() {
  try {
    await loadHistory();
  } catch { /* ignore */ }
}
