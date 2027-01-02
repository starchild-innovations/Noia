const state = {
  currentRun: null,
  agents: [],
  liveTokens: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  // The live run's calls on a model other than its own, for the live cost.
  liveModelUsage: {},
  activeRunId: null,
  eventSource: null,
  currentModel: "",
  compareRunId: null
};

const streamingCards = new Map();

marked.use({ breaks: true, gfm: true });

// Agent replies and reports are Markdown written by a model. The HTML it
// produces is cleaned before it reaches the page: scripts, event handlers,
// javascript: links, forms, frames and inline styles are removed. The same
// rules as client/lib/markdown.mjs.
const SANITIZE_OPTIONS = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "option", "iframe", "object", "embed", "base", "meta", "link"],
  FORBID_ATTR: ["style", "srcset"]
};

const sanitizerReady = typeof DOMPurify !== "undefined" && DOMPurify.isSupported;
if (sanitizerReady) {
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A" && node.hasAttribute("href")) {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer");
    }
  });
}

function renderMarkdown(text) {
  const source = text == null ? "" : String(text);
  // Without a working sanitizer, show the text as plain text rather than as HTML.
  if (!sanitizerReady) return `<pre class="plain-markdown">${escapeHtml(source)}</pre>`;
  return DOMPurify.sanitize(marked.parse(source), SANITIZE_OPTIONS);
}

// --- Cost calculation (client-side, mirrors costCalculator.js) ---
const PRICING = {
  // GPT-6 Luna: prompts up to 272K tokens. OpenAI's higher rate for longer ones
  // ($0.20 / $0.75) is not applied; the README says so.
  "gpt-6-luna": { input: 0.10, output: 0.50 },
  "gpt-4.1": { input: 2.00, output: 8.00 },
  "gpt-4.1-mini": { input: 0.40, output: 1.60 },
  "gpt-4.1-nano": { input: 0.10, output: 0.40 },
  "gpt-5.4": { input: 2.50, output: 15.00 },
  "gpt-5.4-mini": { input: 0.75, output: 4.50 },
  "gpt-5.4-nano": { input: 0.20, output: 1.25 },
  "gpt-4o": { input: 2.50, output: 10.00 },
  "gpt-4o-mini": { input: 0.15, output: 0.60 },
  "o3": { input: 2.00, output: 8.00 },
  "o3-mini": { input: 1.10, output: 4.40 },
  "o4-mini": { input: 1.10, output: 4.40 },
  "claude-opus-5-6": { input: 4.00, output: 20.00 },
  "claude-sonnet-5-6": { input: 2.00, output: 10.00 },
  "claude-opus-5-5": { input: 4.00, output: 20.00 },
  "claude-sonnet-5-5": { input: 2.00, output: 10.00 },
  // Haiku 5.5: prompts up to 100K tokens; above that $0.50 / $2.50.
  "claude-haiku-5-5": { input: 0.10, output: 0.50 },
  "claude-sonnet-5": { input: 2.00, output: 10.00 },
  "claude-fable-5-2": { input: 8.00, output: 40.00 },
  "claude-fable-5-1": { input: 10.00, output: 50.00 },
  "claude-fable-5": { input: 10.00, output: 50.00 },
  // Mythos: the same models and prices as Fable, for verified organizations.
  "claude-mythos-5-2": { input: 8.00, output: 40.00 },
  "claude-mythos-5-1": { input: 10.00, output: 50.00 },
  "claude-mythos-5": { input: 10.00, output: 50.00 },
  "claude-opus-5": { input: 5.00, output: 25.00 },
  "claude-opus-4-8": { input: 5.00, output: 25.00 },
  "claude-opus-4-7": { input: 5.00, output: 25.00 },
  "claude-opus-4-6": { input: 5.00, output: 25.00 },
  "claude-opus-4-5": { input: 5.00, output: 25.00 },
  "claude-sonnet-4-6": { input: 3.00, output: 15.00 },
  "claude-haiku-4-5": { input: 1.00, output: 5.00 },
  // Older and retired models, kept so costs of past runs still show.
  "claude-sonnet-4-5": { input: 3.00, output: 15.00 },
  "claude-sonnet-4-20250514": { input: 3.00, output: 15.00 },
  "claude-3-5-sonnet-20241022": { input: 3.00, output: 15.00 },
  "claude-3-5-haiku-20241022": { input: 0.80, output: 4.00 },
  "claude-3-opus-20240229": { input: 15.00, output: 75.00 }
};

// The price of a call whose prompt is over LONG_PROMPT_TOKENS (client/lib/costs.js).
const LONG_PROMPT_PRICING = {
  "claude-haiku-5-5": { input: 0.50, output: 2.50 }
};
const LONG_PROMPT_TOKENS = 100000;

// The price-table entry for a model id, or null when it has none.
function pricingIdFor(model) {
  if (!model) return null;
  const key = String(model).toLowerCase();
  if (PRICING[key]) return key;
  // Only a dated version of a listed model has its price (client/lib/costs.js).
  const undated = key.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/, "");
  return PRICING[undated] ? undated : null;
}

function clientCalculateCost(model, usage) {
  if (!model || !usage) return 0;
  const pricingId = pricingIdFor(model);
  const pricing = pricingId ? PRICING[pricingId] : null;
  if (!pricing) return 0;
  const input = usage.input_tokens || 0;
  const output = usage.output_tokens || 0;
  const long = LONG_PROMPT_PRICING[pricingId];
  const longIn = long ? Math.min(usage.long_input_tokens || 0, input) : 0;
  const longOut = long ? Math.min(usage.long_output_tokens || 0, output) : 0;
  return ((input - longIn) * pricing.input + (long ? longIn * long.input : 0)) / 1e6
    + ((output - longOut) * pricing.output + (long ? longOut * long.output : 0)) / 1e6;
}

function formatCost(cost) {
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost === 0) return "";
  if (cost < 0.01) return `~$${cost.toFixed(4)}`;
  return `~$${cost.toFixed(2)}`;
}

// The cost line in the comparison view. A run that used no tokens costs nothing
// and says so; tokens with no price on record (an unlisted model) show "N/A".
function compareCostLabel(cost, usage) {
  if (cost == null) return "N/A";
  const total = typeof cost === "number" ? cost : cost.totalCost;
  if (typeof total !== "number" || !Number.isFinite(total)) return "N/A";
  if (total === 0) return usage && usage.total_tokens > 0 ? "N/A" : "$0.00";
  const unpriced = typeof cost === "object" && Array.isArray(cost.unpricedModels) ? cost.unpricedModels : [];
  return unpriced.length > 0 ? `${formatCost(total)} + ${unpriced.join(", ")} tokens not priced` : formatCost(total);
}

const els = {
  statusBadge: document.getElementById("statusBadge"),
  form: document.getElementById("newDiscussionForm"),
  titleInput: document.getElementById("titleInput"),
  topicInput: document.getElementById("topicInput"),
  roundsInput: document.getElementById("roundsInput"),
  startBtn: document.getElementById("startBtn"),
  cancelBtn: document.getElementById("cancelBtn"),
  runMeta: document.getElementById("runMeta"),
  roundsContainer: document.getElementById("roundsContainer"),
  finalReport: document.getElementById("finalReport"),
  copyFinalBtn: document.getElementById("copyFinalBtn"),
  downloadFinalBtn: document.getElementById("downloadFinalBtn"),
  downloadHtmlBtn: document.getElementById("downloadHtmlBtn"),
  historyList: document.getElementById("historyList"),
  historySearch: document.getElementById("historySearch"),
  agentSelect: document.getElementById("agentSelect"),
  memoryEditor: document.getElementById("memoryEditor"),
  saveMemoryBtn: document.getElementById("saveMemoryBtn"),
  agentModelInput: document.getElementById("agentModelInput"),
  saveAgentConfigBtn: document.getElementById("saveAgentConfigBtn"),
  createAgentForm: document.getElementById("createAgentForm"),
  roundTemplate: document.getElementById("roundTemplate"),
  messageTemplate: document.getElementById("messageTemplate"),
  tokenSummary: document.getElementById("tokenSummary"),
  tokenTotal: document.getElementById("tokenTotal"),
  tokenInput: document.getElementById("tokenInput"),
  tokenOutput: document.getElementById("tokenOutput"),
  toastContainer: document.getElementById("toastContainer"),
  tokenCost: document.getElementById("tokenCost"),
  costEstimate: document.getElementById("costEstimate"),
  estimatedCost: document.getElementById("estimatedCost"),
  userInputArea: document.getElementById("userInputArea"),
  userInputText: document.getElementById("userInputText"),
  submitInputBtn: document.getElementById("submitInputBtn"),
  skipInputBtn: document.getElementById("skipInputBtn"),
  templateSelect: document.getElementById("templateSelect"),
  saveTemplateBtn: document.getElementById("saveTemplateBtn"),
  deleteTemplateBtn: document.getElementById("deleteTemplateBtn"),
  evaluationPanel: document.getElementById("evaluationPanel"),
  metricsDisplay: document.getElementById("metricsDisplay"),
  graphCanvas: document.getElementById("graphCanvas"),
  graphTooltip: document.getElementById("graphTooltip"),
  agentInsights: document.getElementById("agentInsights"),
  compareOverlay: document.getElementById("compareOverlay"),
  closeCompareBtn: document.getElementById("closeCompareBtn"),
  compareDivergence: document.getElementById("compareDivergence"),
  compareColA: document.getElementById("compareColA"),
  compareColB: document.getElementById("compareColB")
};

// The session history. Set before init(), which loads it straight away.
let _historyRuns = [];
let _historyTotal = 0;
let _historyQuery = "";
let _historyAsked = 0;
let _historyTimer = null;
const HISTORY_STEP = 50;

init();

async function init() {
  setStatus("Loading");
  await Promise.all([loadHistory(), loadAgents(), loadTemplates()]);
  wireEvents();
  await checkActiveRuns();
  setStatus("Idle");
}

function wireEvents() {
  els.form.addEventListener("submit", onCreateRun);
  els.cancelBtn.addEventListener("click", onCancelRun);
  els.agentSelect.addEventListener("change", onAgentChange);
  els.saveMemoryBtn.addEventListener("click", onSaveMemory);
  els.saveAgentConfigBtn.addEventListener("click", onSaveAgentConfig);
  els.copyFinalBtn.addEventListener("click", copyFinalReport);
  els.downloadFinalBtn.addEventListener("click", downloadFinalReport);
  els.downloadHtmlBtn.addEventListener("click", downloadHtmlReport);
  els.createAgentForm.addEventListener("submit", onCreateAgent);
  els.historySearch.addEventListener("input", onHistorySearch);
  els.submitInputBtn.addEventListener("click", onSubmitUserInput);
  els.skipInputBtn.addEventListener("click", onSkipUserInput);
  els.topicInput.addEventListener("input", updateCostEstimate);
  els.roundsInput.addEventListener("input", updateCostEstimate);
  els.closeCompareBtn.addEventListener("click", () => els.compareOverlay.classList.add("hidden"));
  els.saveTemplateBtn.addEventListener("click", onSaveTemplate);
  els.templateSelect.addEventListener("change", onLoadTemplate);
  els.deleteTemplateBtn.addEventListener("click", onDeleteTemplate);
  updateCostEstimate();
}

// Which running discussion this tab started (client/lib/runSession.js): a reload
// reattaches to that run only, not to another user's run on a shared server.
const MY_RUN_KEY = "noia.myRunId";

function rememberMyRun(runId) {
  try { if (runId) window.sessionStorage.setItem(MY_RUN_KEY, runId); } catch { /* storage off */ }
}

function forgetMyRun() {
  try { window.sessionStorage.removeItem(MY_RUN_KEY); } catch { /* storage off */ }
}

function runToReattach(activeRunIds) {
  let mine = null;
  try { mine = window.sessionStorage.getItem(MY_RUN_KEY); } catch { /* storage off */ }
  if (mine && Array.isArray(activeRunIds) && activeRunIds.includes(mine)) return mine;
  if (mine) forgetMyRun();
  return null;
}

// --- Item 2: Reconnect after page refresh ---
async function checkActiveRuns() {
  try {
    const data = await fetchJson("/api/discussions/active");
    const runId = runToReattach(data.activeRunIds || []);
    if (runId) {
      state.activeRunId = runId;
      setFormLocked(true); // shows the Cancel button, as starting a run does
      setRunningUI(runId);
      // The stream only carries what happens from now on: first show what the
      // run has already saved (its title, finished rounds and tokens so far).
      try {
        const saved = await fetchJson(`/api/runs/${encodeURIComponent(runId)}`);
        if (saved.run && state.activeRunId === runId) showSavedPartOfRun(saved.run);
      } catch { /* the rounds still to come are shown as they arrive */ }
      connectSSE(runId);
      showToast("Reconnected to your discussion.");
    }
  } catch {
    // No active runs or endpoint unavailable
  }
}

// A run still going, as far as it has been saved: its rounds and token count.
function showSavedPartOfRun(run) {
  renderRun(run);
  toggleRunButtons(false); // no final report yet
  const metaStrong = els.runMeta.querySelector("strong");
  if (metaStrong) metaStrong.textContent = run.title || run.topic || run.id;
  const usage = (run.metadata && run.metadata.tokenUsage) || {};
  state.liveTokens = {
    input_tokens: usage.input_tokens || 0,
    output_tokens: usage.output_tokens || 0,
    total_tokens: usage.total_tokens || 0,
    long_input_tokens: usage.long_input_tokens || 0,
    long_output_tokens: usage.long_output_tokens || 0
  };
  state.liveModelUsage = (run.metadata && run.metadata.modelUsage) || {};
  state.currentModel = (run.metadata && run.metadata.model) || "";
}

async function onCreateRun(event) {
  event.preventDefault();
  const title = els.titleInput.value.trim();
  const topic = els.topicInput.value.trim();
  const rounds = Number(els.roundsInput.value || 4);

  if (!topic) {
    showToast("Topic is required.", "error");
    return;
  }

  // Item 5: Prevent duplicate submission
  if (state.activeRunId) {
    showToast("A discussion is already running.", "error");
    return;
  }

  setStatus("Starting...");
  setFormLocked(true);
  els.roundsContainer.innerHTML = "";
  els.finalReport.classList.add("hidden");
  els.tokenSummary.classList.add("hidden");
  state.liveTokens = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  state.liveModelUsage = {};
  state.currentModel = "";
  els.costEstimate.classList.add("hidden");

  let stages = null;
  const stagesRaw = (document.getElementById("stagesInput").value || "").trim();
  if (stagesRaw) {
    try {
      stages = JSON.parse(stagesRaw);
      if (!Array.isArray(stages)) {
        showToast("Stages must be a JSON array.", "error");
        setFormLocked(false);
        setStatus("Idle");
        return;
      }
    } catch {
      showToast("Invalid JSON in stages field.", "error");
      setFormLocked(false);
      setStatus("Idle");
      return;
    }
  }

  try {
    const response = await fetchJson("/api/discussions", {
      method: "POST",
      body: JSON.stringify({
        title, topic, rounds, stages,
        settings: {
          autoMemory: document.getElementById("autoMemoryCheck").checked,
          webSearch: document.getElementById("webSearchCheck").checked,
          interactive: document.getElementById("interactiveCheck").checked
        }
      })
    });

    const runId = response.runId;
    rememberMyRun(runId);
    state.activeRunId = runId;
    setRunningUI(runId);
    connectSSE(runId);
  } catch (error) {
    setStatus("Idle");
    setFormLocked(false);
    showToast(error.message || "Failed to start discussion.", "error");
  }
}

function setRunningUI(runId) {
  const title = els.titleInput.value.trim();
  const topic = els.topicInput.value.trim();
  const rounds = els.roundsInput.value;

  els.runMeta.classList.remove("empty");
  els.runMeta.innerHTML = `
    <strong>${escapeHtml(title || topic || runId)}</strong><br />
    <span>${escapeHtml(runId)}</span><br />
    <span>Rounds: ${escapeHtml(rounds)} | Status: running</span>
  `;
}

function connectSSE(runId) {
  closeSSE();

  const source = new EventSource(`/api/discussions/${encodeURIComponent(runId)}/stream`);
  state.eventSource = source;
  let currentRoundCard = null;

  source.addEventListener("title-update", (e) => {
    try {
      const data = JSON.parse(e.data);
      if (data.title) {
        const metaStrong = els.runMeta.querySelector("strong");
        if (metaStrong) metaStrong.textContent = data.title;
        els.titleInput.value = data.title;
      }
    } catch {
      // SSE error handling hardening
    }
  });

  source.addEventListener("research-start", () => {
    setStatus("Searching sources...");
  });

  source.addEventListener("research-complete", (e) => {
    try {
      const data = JSON.parse(e.data);
      if (data.error) showToast(`This discussion has no background research from the web: ${data.error}.`, "error");
      if (data.sourceCount > 0) {
        showToast(`Found ${data.sourceCount} research sources.`);
      }
    } catch {
      // SSE error handling hardening
    }
  });

  source.addEventListener("round-start", (e) => {
    try {
      const data = JSON.parse(e.data);
      currentRoundCard = appendRoundCard(data);
      setStatus(`Round ${data.round}: ${data.stage}`);
    } catch {
      // SSE error handling hardening
    }
  });

  source.addEventListener("agent-token", (e) => {
    try {
      const data = JSON.parse(e.data);
      const key = `${data.round}-${data.agentId}`;
      let card = streamingCards.get(key);
      if (!currentRoundCard) currentRoundCard = appendRoundCard({ round: data.round, stage: "in progress" });
      if (!card && currentRoundCard) {
        const fragment = els.messageTemplate.content.cloneNode(true);
        const msgCard = fragment.querySelector(".msg-card");
        fragment.querySelector("h4").textContent = data.agentName || data.agentId;
        fragment.querySelector(".msg-time").textContent = "streaming...";
        msgCard.classList.add(agentCssClass(data.agentId), "streaming");
        const contentEl = fragment.querySelector(".msg-content");
        currentRoundCard.querySelector(".messages").appendChild(fragment);
        card = currentRoundCard.querySelector(".messages").lastElementChild;
        card._rawText = "";
        streamingCards.set(key, card);
      }
      if (card) {
        card._rawText += data.token;
        scheduleMarkdownUpdate(card.querySelector(".msg-content"), card);
      }
    } catch { /* SSE error handling */ }
  });

  // A try failed part-way and starts again: drop its text, so it is not shown twice.
  source.addEventListener("stream-restart", (e) => {
    try {
      const data = JSON.parse(e.data);
      const target = data.agentId === "coordinator" ? els.finalReport : streamingCards.get(`${data.round}-${data.agentId}`);
      if (!target) return;
      target._rawText = "";
      const contentEl = target === els.finalReport ? target : target.querySelector(".msg-content");
      contentEl.innerHTML = "";
    } catch { /* SSE error handling */ }
  });

  source.addEventListener("agent-response", (e) => {
    try {
      const data = JSON.parse(e.data);
      const key = `${data.round}-${data.agentId}`;
      const streamCard = streamingCards.get(key);
      if (streamCard) {
        streamCard.classList.remove("streaming");
        streamCard.querySelector(".msg-time").textContent = new Date(data.timestamp).toLocaleTimeString();
        showFinalMarkdown(streamCard.querySelector(".msg-content"), data.content);
        addCutOffBadge(streamCard, data);
        streamingCards.delete(key);
      } else {
        if (!currentRoundCard) currentRoundCard = appendRoundCard({ round: data.round, stage: "in progress" });
        appendMessageToRound(currentRoundCard, data);
      }
      // The server sends the run's totals so far, split by model, so the live
      // cost counts each call at the price of the model that served it.
      if (data.runTokenUsage) {
        if (data.runModel) state.currentModel = data.runModel;
        state.liveModelUsage = data.runModelUsage || {};
        state.liveTokens = { ...data.runTokenUsage };
        displayTokens(state.liveTokens);
      } else if (data.tokenUsage) {
        updateLiveTokens(data.tokenUsage);
      }
    } catch {
      // SSE error handling hardening
    }
  });

  source.addEventListener("coordinator-token", (e) => {
    try {
      const data = JSON.parse(e.data);
      els.finalReport.classList.remove("hidden");
      if (!els.finalReport._rawText) els.finalReport._rawText = "";
      els.finalReport._rawText += data.token;
      scheduleMarkdownUpdate(els.finalReport);
    } catch { /* SSE error handling */ }
  });

  source.addEventListener("tool-event", (e) => {
    try {
      const data = JSON.parse(e.data);
      const key = `${data.round}-${data.agentId}`;
      const card = streamingCards.get(key);
      if (card) {
        const timeEl = card.querySelector(".msg-time");
        timeEl.textContent = data.status === "searching" ? "Searching the web..." : "streaming...";
      }
    } catch { /* SSE error handling */ }
  });

  source.addEventListener("final-report", (e) => {
    try {
      const data = JSON.parse(e.data);
      els.finalReport._rawText = "";
      showFinalMarkdown(els.finalReport, data.report);
      els.finalReport.classList.remove("hidden");
      toggleRunButtons(true);
      if (data.runModelUsage) state.liveModelUsage = data.runModelUsage;
      if (data.tokenUsage) displayTokens(data.tokenUsage, data.runModel, data.runModelUsage);
    } catch {
      // SSE error handling hardening
    }
  });

  source.addEventListener("round-paused", (e) => {
    try {
      const data = JSON.parse(e.data);
      els.userInputArea.classList.remove("hidden");
      els.userInputText.value = "";
      els.userInputText.focus();
      setStatus(`Paused after round ${data.round} — waiting for input`);
    } catch { /* SSE error handling */ }
  });

  source.addEventListener("round-resumed", (e) => {
    try {
      const data = JSON.parse(e.data);
      els.userInputArea.classList.add("hidden");
      showToast(`Round ${data.round} resuming${data.userInput ? " with your input" : ""}.`);
    } catch { /* SSE error handling */ }
  });

  source.addEventListener("compression-start", () => {
    setStatus("Compressing context...");
  });

  source.addEventListener("compression-complete", () => {
    showToast("Context compressed.");
  });

  source.addEventListener("evaluation-start", () => {
    setStatus("Evaluating discussion...");
  });

  source.addEventListener("evaluation-complete", (e) => {
    try {
      const data = JSON.parse(e.data);
      if (data.metrics) renderMetrics(data.metrics);
      if (data.graph) renderArgumentGraph(data.graph);
      els.evaluationPanel.classList.remove("hidden");
      showToast(evaluationDoneMessage(data.metrics));
    } catch { /* SSE error handling */ }
  });

  source.addEventListener("memory-update-start", () => {
    setStatus("Updating agent memories...");
  });

  source.addEventListener("memory-update-complete", (e) => {
    try {
      // The server says which memories changed.
      const data = JSON.parse(e.data);
      showToast(data.message || "Memory update finished.", data.failed && data.failed.length > 0 ? "error" : "info");
    } catch { /* SSE error handling */ }
  });

  source.addEventListener("run-complete", (e) => {
    try {
      const data = JSON.parse(e.data);
      forgetMyRun();
      if (data.tokenUsage) displayTokens(data.tokenUsage, data.runModel, data.runModelUsage);
      loadRunById(runId);
    } catch {
      // Item 3: SSE error handling hardening
    }
    finishRun();
    showToast("Discussion completed.");
    loadHistory();
    refreshAgentMemory();
  });

  source.addEventListener("run-cancelled", () => {
    forgetMyRun();
    finishRun();
    showToast("Discussion cancelled.");
    loadHistory();
    refreshAgentMemory();
  });

  source.addEventListener("error", (e) => {
    try {
      const data = JSON.parse(e.data);
      forgetMyRun(); // the server said the run failed
      showToast(data.message || "Discussion failed.", "error");
    } catch {
      // The connection dropped (a reload does this too): the run may still be
      // going, and a reload reattaches to it.
      showToast("Discussion failed or connection lost.", "error");
    }
    finishRun();
    loadHistory();
    refreshAgentMemory();
  });
}

// One line naming the replies that stopped before they were finished, by reason.
function describeCutOffs(cutOffs) {
  const byReason = new Map();
  for (const c of cutOffs || []) byReason.set(c.reason, [...(byReason.get(c.reason) || []), c.what]);
  return [...byReason].map(([reason, whats]) => `Cut off because ${reason}: ${whats.join("; ")}.`).join(" ");
}

// Marks a reply that stopped before it was finished, with the reason as its title.
function addCutOffBadge(card, message) {
  if (!message.cutOff) return;
  const badge = document.createElement("span");
  badge.className = "cut-off-badge";
  badge.textContent = "cut off";
  badge.title = `Cut off: ${message.cutOff}.`;
  card.querySelector("h4").after(badge);
}

function closeSSE() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
}

function finishRun() {
  closeSSE();
  state.activeRunId = null;
  streamingCards.clear();
  els.userInputArea.classList.add("hidden");
  setStatus("Idle");
  setFormLocked(false);
}

function scheduleMarkdownUpdate(element, rawTextSource) {
  if (element._mdTimer) return;
  const source = rawTextSource || element;
  element._mdTimer = setTimeout(() => {
    element.innerHTML = renderMarkdown(source._rawText || "");
    element._mdTimer = null;
  }, 80);
}

// The finished text. A streaming update still waiting would replace it again.
function showFinalMarkdown(element, text) {
  clearTimeout(element._mdTimer);
  element._mdTimer = null;
  element.innerHTML = renderMarkdown(text || "");
}

async function onSubmitUserInput() {
  if (!state.activeRunId) return;
  const input = els.userInputText.value.trim();
  if (!input) {
    showToast("Please enter some input or click Skip.", "error");
    return;
  }
  try {
    await fetchJson(`/api/discussions/${encodeURIComponent(state.activeRunId)}/input`, {
      method: "POST",
      body: JSON.stringify({ input })
    });
  } catch (error) {
    showToast(error.message || "Failed to submit input.", "error");
  }
}

async function onSkipUserInput() {
  if (!state.activeRunId) return;
  try {
    await fetchJson(`/api/discussions/${encodeURIComponent(state.activeRunId)}/input`, {
      method: "POST",
      body: JSON.stringify({ input: "(No additional user input)" })
    });
  } catch (error) {
    showToast(error.message || "Failed to skip.", "error");
  }
}

let _estimateAsked = 0;

async function updateCostEstimate() {
  const mine = ++_estimateAsked;
  const topic = els.topicInput.value.trim();
  const rounds = Number(els.roundsInput.value || 4);
  // No figure for a number of rounds a discussion cannot have.
  if (!topic || !Number.isInteger(rounds) || rounds < 2 || rounds > 8) {
    els.costEstimate.classList.add("hidden");
    return;
  }
  try {
    const data = await fetchJson(`/api/cost/estimate?topicLength=${topic.length}&rounds=${rounds}`);
    if (mine !== _estimateAsked) return; // typed on since: a later answer decides
    if (data.estimate && data.estimate.estimatedCost > 0) {
      els.estimatedCost.textContent = formatCost(data.estimate.estimatedCost);
      els.costEstimate.classList.remove("hidden");
    } else {
      els.costEstimate.classList.add("hidden");
    }
  } catch {
    els.costEstimate.classList.add("hidden");
  }
}

// --- Templates ---
let _templates = [];

async function loadTemplates() {
  try {
    const data = await fetchJson("/api/templates");
    _templates = data.templates || [];
    els.templateSelect.innerHTML = '<option value="">-- Load Template --</option>';
    for (const tmpl of _templates) {
      const opt = document.createElement("option");
      opt.value = tmpl.id;
      opt.textContent = tmpl.name;
      els.templateSelect.appendChild(opt);
    }
    els.deleteTemplateBtn.classList.add("hidden");
  } catch { /* no templates */ }
}

// The stages field as a list (null when empty), or `error` when the text is not
// a JSON list. A template is not saved with unreadable stages left out.
function readStagesField(raw) {
  const text = String(raw || "").trim();
  if (!text) return { stages: null };
  try {
    const stages = JSON.parse(text);
    if (Array.isArray(stages)) return { stages };
  } catch { /* reported below */ }
  return { error: "Not saved: the stages field is not a valid JSON list. Fix it or clear it, then save again." };
}

async function onSaveTemplate() {
  // Checked before asking for a name: stages that cannot be read are not dropped quietly.
  const { stages, error: stagesError } = readStagesField(document.getElementById("stagesInput").value);
  if (stagesError) {
    showToast(stagesError, "error");
    return;
  }
  const name = prompt("Template name:");
  if (!name || !name.trim()) return;
  try {
    await fetchJson("/api/templates", {
      method: "POST",
      body: JSON.stringify({
        name: name.trim(),
        topic: els.topicInput.value.trim(),
        rounds: Number(els.roundsInput.value || 4),
        stages,
        settings: {
          autoMemory: document.getElementById("autoMemoryCheck").checked,
          webSearch: document.getElementById("webSearchCheck").checked,
          interactive: document.getElementById("interactiveCheck").checked
        }
      })
    });
    showToast("Template saved.");
    await loadTemplates();
  } catch (error) {
    showToast(error.message || "Failed to save template.", "error");
  }
}

function onLoadTemplate() {
  const id = els.templateSelect.value;
  if (!id) {
    els.deleteTemplateBtn.classList.add("hidden");
    return;
  }
  const tmpl = _templates.find((t) => t.id === id);
  if (!tmpl) return;
  els.topicInput.value = tmpl.topic || "";
  els.roundsInput.value = tmpl.rounds || 4;
  els.titleInput.value = "";
  document.getElementById("stagesInput").value = tmpl.stages ? JSON.stringify(tmpl.stages, null, 2) : "";
  if (tmpl.settings) {
    document.getElementById("autoMemoryCheck").checked = tmpl.settings.autoMemory !== false;
    document.getElementById("webSearchCheck").checked = tmpl.settings.webSearch === true;
    document.getElementById("interactiveCheck").checked = tmpl.settings.interactive === true;
  }
  els.deleteTemplateBtn.classList.remove("hidden");
  updateCostEstimate();
}

async function onDeleteTemplate() {
  const id = els.templateSelect.value;
  if (!id) return;
  const tmpl = _templates.find((t) => t.id === id);
  if (!confirm(`Delete template "${tmpl ? tmpl.name : id}"?`)) return;
  try {
    await fetchJson(`/api/templates/${encodeURIComponent(id)}`, { method: "DELETE" });
    showToast("Template deleted.");
    await loadTemplates();
  } catch (error) {
    showToast(error.message || "Failed to delete template.", "error");
  }
}

// --- Branching ---
async function onBranchFromRound(runId, round) {
  if (state.activeRunId) {
    showToast("Cannot branch while a discussion is running.", "error");
    return;
  }
  if (!confirm(`Branch from round ${round}? This creates a new discussion continuing from that point.`)) return;
  try {
    setStatus("Branching...");
    const response = await fetchJson(`/api/runs/${encodeURIComponent(runId)}/branch`, {
      method: "POST",
      body: JSON.stringify({ round })
    });
    // As starting a discussion does: the view, Cancel and a reload follow the
    // new run, not the one it was branched from.
    const newRunId = response.runId;
    rememberMyRun(newRunId);
    state.activeRunId = newRunId;
    state.currentRun = null;
    setFormLocked(true);
    setRunningUI(newRunId);
    try {
      const saved = await fetchJson(`/api/runs/${encodeURIComponent(newRunId)}`);
      if (saved.run && state.activeRunId === newRunId) showSavedPartOfRun(saved.run);
    } catch { /* the rounds still to come are shown as they arrive */ }
    connectSSE(newRunId);
    showToast(`Branched from round ${round}. New run started.`);
    loadHistory();
  } catch (error) {
    setStatus("Idle");
    showToast(error.message || "Branch failed.", "error");
  }
}

function wireBranchBtn(roundCard, runId, round, isLast) {
  const btn = roundCard.querySelector(".branch-btn");
  if (!btn) return;
  // Nothing follows the last round, so there is nothing to branch into.
  if (isLast) { btn.remove(); return; }
  if (state.activeRunId) btn.disabled = true;
  btn.addEventListener("click", () => onBranchFromRound(runId, round));
}

// --- Annotations ---
function wireAnnotateBtn(msgCard, runId, round, agentId) {
  const btn = msgCard.querySelector(".annotate-btn");
  if (!btn) return;
  btn.addEventListener("click", () => {
    // Toggle form
    let form = msgCard.querySelector(".annotation-form");
    if (form) { form.remove(); return; }
    form = document.createElement("div");
    form.className = "annotation-form";
    form.innerHTML = `<textarea placeholder="Add a note..." rows="2"></textarea><button type="button">Save</button><button type="button">Cancel</button>`;
    const [saveBtn, cancelBtn] = form.querySelectorAll("button");
    cancelBtn.addEventListener("click", () => form.remove());
    saveBtn.addEventListener("click", async () => {
      const text = form.querySelector("textarea").value.trim();
      if (!text) return;
      try {
        const result = await fetchJson(`/api/runs/${encodeURIComponent(runId)}/annotations`, {
          method: "POST",
          body: JSON.stringify({ round, agentId, text })
        });
        form.remove();
        appendAnnotationToCard(msgCard, runId, result.annotation);
      } catch (error) {
        showToast(error.message || "Failed to save annotation.", "error");
      }
    });
    msgCard.appendChild(form);
    form.querySelector("textarea").focus();
  });
}

function appendAnnotationToCard(msgCard, runId, ann) {
  const list = msgCard.querySelector(".annotations-list");
  if (!list) return;
  const el = document.createElement("div");
  el.className = "annotation";
  el.dataset.annotationId = ann.id;
  el.innerHTML = `<span class="annotation-text">${escapeHtml(ann.text)}</span><span class="annotation-time">${new Date(ann.timestamp).toLocaleString()}</span><button class="annotation-delete" title="Delete">×</button>`;
  el.querySelector(".annotation-delete").addEventListener("click", async () => {
    try {
      await fetchJson(`/api/runs/${encodeURIComponent(runId)}/annotations/${ann.id}`, { method: "DELETE" });
      el.remove();
    } catch (error) {
      showToast(error.message || "Failed to delete annotation.", "error");
    }
  });
  list.appendChild(el);
}

async function loadAnnotationsForRun(runId) {
  try {
    const data = await fetchJson(`/api/runs/${encodeURIComponent(runId)}/annotations`);
    const annotations = data.annotations || [];
    for (const ann of annotations) {
      const cards = document.querySelectorAll(`.msg-card[data-round="${ann.round}"][data-agent-id="${ann.agentId}"]`);
      for (const card of cards) {
        appendAnnotationToCard(card, runId, ann);
      }
    }
  } catch { /* no annotations */ }
}

// Item 1: Cancel running discussion
async function onCancelRun() {
  if (!state.activeRunId) return;

  try {
    await fetchJson(`/api/discussions/${encodeURIComponent(state.activeRunId)}`, {
      method: "DELETE"
    });
    showToast("Cancellation requested.");
  } catch (error) {
    showToast(error.message || "Cancel failed.", "error");
  }
}

// Item 5: Lock/unlock form during run
function setFormLocked(locked) {
  els.startBtn.disabled = locked;
  els.topicInput.disabled = locked;
  els.titleInput.disabled = locked;
  els.roundsInput.disabled = locked;
  els.cancelBtn.classList.toggle("hidden", !locked);
  toggleRunButtons(!locked && state.currentRun && state.currentRun.finalReport);
}

async function loadRunById(runId) {
  try {
    const data = await fetchJson(`/api/runs/${encodeURIComponent(runId)}`);
    if (state.activeRunId) return; // another run was started meanwhile
    state.currentRun = data.run;
    renderRun(data.run); // the saved run, with its notes and its export buttons
  } catch { /* ignore */ }
}

// What the user wrote in the pause before this round.
function showGuidance(roundCard, text) {
  const line = roundCard.querySelector(".user-guidance");
  line.textContent = text ? `User guidance: ${text}` : "";
  line.classList.toggle("hidden", !text);
}

function appendRoundCard(data) {
  const fragment = els.roundTemplate.content.cloneNode(true);
  const card = fragment.querySelector(".round-card");
  card.querySelector("h3").textContent = `Round ${data.round}: ${data.stage}`;
  card.querySelector(".coordinator-line").textContent = data.coordinatorPrompt
    ? `Coordinator: ${data.coordinatorPrompt}`
    : "";
  showGuidance(card, data.userInput);
  els.roundsContainer.appendChild(fragment);
  const appended = els.roundsContainer.lastElementChild;
  appended.scrollIntoView({ behavior: "smooth", block: "end" });
  return appended;
}

function appendMessageToRound(roundCard, data) {
  const fragment = els.messageTemplate.content.cloneNode(true);
  const msgCard = fragment.querySelector(".msg-card");
  msgCard.dataset.round = data.round || "";
  msgCard.dataset.agentId = data.agentId || "";
  fragment.querySelector("h4").textContent = data.agentName || data.agentId;
  fragment.querySelector(".msg-time").textContent = new Date(data.timestamp).toLocaleTimeString();
  fragment.querySelector(".msg-content").innerHTML = renderMarkdown(data.content || "");
  addCutOffBadge(msgCard, data);
  msgCard.classList.add(agentCssClass(data.agentId));
  roundCard.querySelector(".messages").appendChild(fragment);
  const appended = roundCard.querySelector(".messages").lastElementChild;
  if (state.currentRun || state.activeRunId) {
    wireAnnotateBtn(appended, (state.currentRun && state.currentRun.id) || state.activeRunId, data.round, data.agentId);
  }
  roundCard.scrollIntoView({ behavior: "smooth", block: "end" });
}

function updateLiveTokens(usage) {
  state.liveTokens.input_tokens += usage.input_tokens || 0;
  state.liveTokens.output_tokens += usage.output_tokens || 0;
  state.liveTokens.total_tokens += usage.total_tokens || 0;
  if ((usage.input_tokens || 0) > LONG_PROMPT_TOKENS) {
    state.liveTokens.long_input_tokens = (state.liveTokens.long_input_tokens || 0) + usage.input_tokens;
    state.liveTokens.long_output_tokens = (state.liveTokens.long_output_tokens || 0) + (usage.output_tokens || 0);
  }
  displayTokens(state.liveTokens);
}

// A whole run's cost, each call at the price of the model that served it, as the
// server's calculateRunCost does: modelUsage (run.metadata.modelUsage) holds the
// calls made on a model other than the run's own; the rest was on the run's model.
function clientRunCost(model, usage, modelUsage) {
  if (!usage) return 0;
  const rest = { ...usage };
  let total = 0;
  for (const [other, part] of Object.entries(modelUsage || {})) {
    if (!part || other === model) continue;
    for (const field of ["input_tokens", "output_tokens", "total_tokens", "long_input_tokens", "long_output_tokens"]) {
      if (rest[field] !== undefined) rest[field] = Math.max(0, (rest[field] || 0) - (part[field] || 0));
    }
    total += clientCalculateCost(other, part);
  }
  return total + clientCalculateCost(model, rest);
}

// The models among a run's calls that used tokens but have no price on record
// (client/lib/costs.js clientUnpricedModels): the cost leaves their tokens out.
function clientUnpricedModels(model, usage, modelUsage) {
  if (!usage) return [];
  const rest = { ...usage };
  const out = [];
  const used = (u) => u && ((u.input_tokens || 0) + (u.output_tokens || 0)) > 0;
  for (const [other, part] of Object.entries(modelUsage || {})) {
    if (!part || other === model) continue;
    for (const field of ["input_tokens", "output_tokens"]) {
      if (rest[field] !== undefined) rest[field] = Math.max(0, (rest[field] || 0) - (part[field] || 0));
    }
    if (used(part) && !pricingIdFor(other)) out.push(other);
  }
  if (model && used(rest) && !pricingIdFor(model)) out.unshift(model);
  return out;
}

// "~$0.22", "~$0.22 + gpt-5 tokens not priced", "not available (...)" or "".
function runCostLabel(cost, unpriced) {
  const note = unpriced && unpriced.length > 0 ? `${unpriced.join(", ")} tokens not priced` : "";
  const text = formatCost(cost);
  if (text) return note ? `${text} + ${note}` : text;
  return note ? `not available (${note})` : "";
}

function displayTokens(usage, model, modelUsage) {
  els.tokenTotal.textContent = (usage.total_tokens || 0).toLocaleString();
  els.tokenInput.textContent = (usage.input_tokens || 0).toLocaleString();
  els.tokenOutput.textContent = (usage.output_tokens || 0).toLocaleString();
  const costModel = model || state.currentModel || "";
  // A saved run passes its own model and modelUsage; the live run uses state's.
  const costModelUsage = model ? (modelUsage || {}) : state.liveModelUsage;
  const label = runCostLabel(clientRunCost(costModel, usage, costModelUsage), clientUnpricedModels(costModel, usage, costModelUsage));
  els.tokenCost.textContent = label ? ` | Cost: ${label}` : "";
  els.tokenSummary.classList.remove("hidden");
}

// The newest `count` runs, or those that match the filter: as client/lib/history.js.
async function loadHistory(count = Math.max(HISTORY_STEP, _historyRuns.length)) {
  const mine = ++_historyAsked;
  const size = Math.min(count, 200); // the server's own limit
  const byId = new Map();
  let total = 0;
  for (let page = 1; ; page += 1) {
    const data = await fetchJson(`/api/runs?page=${page}&limit=${size}&q=${encodeURIComponent(_historyQuery)}`);
    const runs = data.runs || [];
    total = data.total || 0;
    for (const run of runs) byId.set(run.id, run);
    if (runs.length === 0 || page * size >= Math.min(count, total)) break;
  }
  if (mine !== _historyAsked) return; // a later request (more typing) decides
  _historyRuns = [...byId.values()].slice(0, count);
  _historyTotal = total;
  renderHistory(_historyRuns);
}

async function showHistory(count) {
  try {
    await loadHistory(count);
  } catch (error) {
    showToast(error.message || "Could not load the session history.", "error");
  }
}

function renderHistory(runs) {
  els.historyList.innerHTML = "";
  for (const run of runs) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "history-item";
    item.setAttribute("role", "listitem");
    const branchInfo = run.branchedFrom ? `<span class="branch-indicator">branched from round ${run.branchedFrom.round}</span>` : "";
    item.innerHTML = `
      <h4>${escapeHtml(run.title || run.topic)}</h4>
      <p>${escapeHtml(run.id)} | ${escapeHtml(run.status)} | ${new Date(run.createdAt).toLocaleString()}</p>
      ${branchInfo}
      ${run.cutOffCount ? `<span class="cut-off-badge">${Number(run.cutOffCount)} cut off</span>` : ""}
    `;

    item.addEventListener("click", async () => {
      setStatus("Loading Run");
      try {
        const dataById = await fetchJson(`/api/runs/${encodeURIComponent(run.id)}`);
        state.currentRun = dataById.run;
        renderRun(dataById.run);
      } catch (error) {
        showToast(error.message || "Could not load run.", "error");
      } finally {
        setStatus("Idle");
      }
    });

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "delete-run-btn";
    deleteBtn.textContent = "Delete";
    deleteBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete "${run.title || run.topic}"?\n\nWhat this discussion added to the agents' memory stays, and later discussions can use it. You can edit it under Agent Memory.`)) return;
      try {
        await fetchJson(`/api/runs/${encodeURIComponent(run.id)}`, { method: "DELETE" });
        showToast("Run deleted.");
        await loadHistory();
      } catch (error) {
        showToast(error.message || "Delete failed.", "error");
      }
    });
    item.appendChild(deleteBtn);

    const compareBtn = document.createElement("button");
    compareBtn.type = "button";
    compareBtn.className = "compare-run-btn";
    compareBtn.textContent = state.compareRunId && state.compareRunId !== run.id ? "Compare" : "Select";
    compareBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      onCompareClick(run.id);
    });
    item.appendChild(compareBtn);

    els.historyList.appendChild(item);
  }

  if (!runs.length) {
    const none = document.createElement("p");
    none.textContent = _historyQuery ? `No saved run has "${_historyQuery}" in its title, topic or ID.` : "No saved runs yet.";
    els.historyList.appendChild(none);
  }

  if (runs.length < _historyTotal) {
    const more = document.createElement("p");
    more.className = "history-more";
    more.textContent = `Showing the newest ${runs.length} of ${_historyTotal}${_historyQuery ? " matching" : ""} runs. `;
    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.textContent = "Show older runs";
    moreBtn.addEventListener("click", () => showHistory(runs.length + HISTORY_STEP));
    more.appendChild(moreBtn);
    els.historyList.appendChild(more);
  }
}

// Item 9: Search/filter runs
function onHistorySearch() {
  // The server searches every saved run, once the typing pauses.
  clearTimeout(_historyTimer);
  _historyTimer = setTimeout(() => {
    _historyQuery = els.historySearch.value.trim();
    showHistory(HISTORY_STEP);
  }, 250);
}

async function loadAgents() {
  const data = await fetchJson("/api/agents");
  state.agents = data.agents || [];

  els.agentSelect.innerHTML = "";
  for (const agent of state.agents) {
    const option = document.createElement("option");
    option.value = agent.id;
    option.textContent = agent.name;
    els.agentSelect.appendChild(option);
  }

  if (state.agents.length) {
    openAgentMemory(state.agents[0]);
    loadAgentInsights(state.agents[0].id);
  }
}

// The memory box remembers the text and version it was loaded with
// (client/lib/agentMemory.js), so a save cannot wipe out what a run has added.
function openAgentMemory(agent) {
  els.memoryEditor.value = agent ? agent.memory || "" : "";
  state.memoryLoadedText = els.memoryEditor.value;
  state.memoryVersion = agent ? agent.memoryVersion || "" : "";
}

// A run adds to the agents' memory: show it, unless the box has unsaved edits.
async function refreshAgentMemory() {
  try {
    state.agents = (await fetchJson("/api/agents")).agents || [];
  } catch {
    return; // saving still checks the version
  }
  const agent = state.agents.find((item) => item.id === els.agentSelect.value);
  if (agent && agent.memoryVersion !== state.memoryVersion && els.memoryEditor.value === state.memoryLoadedText) {
    openAgentMemory(agent);
  }
}

async function onAgentChange() {
  const agentId = els.agentSelect.value;
  const agent = state.agents.find((item) => item.id === agentId);
  openAgentMemory(agent);
  try {
    const data = await fetchJson(`/api/agents/${encodeURIComponent(agentId)}/config`);
    els.agentModelInput.value = (data.agent && data.agent.config && data.agent.config.model) || "";
  } catch {
    els.agentModelInput.value = "";
  }
  loadAgentInsights(agentId);
}

async function loadAgentInsights(agentId) {
  try {
    const data = await fetchJson(`/api/agents/${encodeURIComponent(agentId)}/insights`);
    const ins = data.insights;
    const sizeDisplay = ins.totalSize < 1024 ? `${ins.totalSize} B` : `${(ins.totalSize / 1024).toFixed(1)} KB`;
    els.agentInsights.innerHTML = `
      <div class="insight-row"><span>Memory Size</span><strong>${sizeDisplay}</strong></div>
      <div class="insight-row"><span>Sections</span><strong>${ins.sectionCount}</strong></div>
      <div class="insight-row"><span>Discussions</span><strong>${ins.sessionCount}</strong></div>
      <div class="insight-row"><span>Topics</span><strong>${escapeHtml((ins.topicKeywords || []).slice(0, 5).join(", ") || "None")}</strong></div>
    `;
    els.agentInsights.classList.remove("hidden");
  } catch {
    els.agentInsights.classList.add("hidden");
  }
}

async function onCreateAgent(event) {
  event.preventDefault();
  const name = document.getElementById("newAgentName").value.trim();
  const purpose = document.getElementById("newAgentPurpose").value.trim();
  const identity = document.getElementById("newAgentIdentity").value;
  const system = document.getElementById("newAgentSystem").value;
  const model = document.getElementById("newAgentModel").value.trim();

  if (!name || !system) {
    showToast("Agent name and system prompt are required.", "error");
    return;
  }

  try {
    await fetchJson("/api/agents", {
      method: "POST",
      body: JSON.stringify({ name, purpose, identity, system, model: model || undefined })
    });
    await loadAgents();
    els.createAgentForm.reset();
    showToast("Agent created.");
  } catch (error) {
    showToast(error.message || "Failed to create agent.", "error");
  }
}

async function onSaveAgentConfig() {
  const agentId = els.agentSelect.value;
  if (!agentId) return;
  try {
    await fetchJson(`/api/agents/${encodeURIComponent(agentId)}/config`, {
      method: "PUT",
      body: JSON.stringify({ model: els.agentModelInput.value.trim() })
    });
    showToast("Agent model saved.");
  } catch (error) {
    showToast(error.message || "Config update failed.", "error");
  }
}

async function onSaveMemory() {
  const agentId = els.agentSelect.value;
  if (!agentId) {
    return;
  }

  setStatus("Saving Memory");
  try {
    const memory = els.memoryEditor.value;
    const saved = await fetchJson(`/api/agents/${encodeURIComponent(agentId)}/memory`, {
      method: "PUT",
      body: JSON.stringify({ memory, version: state.memoryVersion })
    });
    const local = state.agents.find((agent) => agent.id === agentId);
    if (local) {
      local.memory = memory;
      local.memoryVersion = saved.version;
    }
    if (els.agentSelect.value === agentId) {
      state.memoryLoadedText = memory;
      state.memoryVersion = saved.version;
    }
    showToast("Memory saved.");
  } catch (error) {
    showToast(error.message || "Memory update failed.", "error");
    if (error.status === 409 && confirm("This agent's memory has changed since you opened it, so your edit was not saved.\n\nOK loads the current memory and drops your edit. Cancel keeps your text in the box, so you can copy it first.")) {
      state.memoryLoadedText = els.memoryEditor.value; // the edit may be replaced
      await refreshAgentMemory();
    }
  } finally {
    setStatus("Idle");
  }
}

function renderRun(run) {
  if (!run) {
    return;
  }

  els.runMeta.classList.remove("empty");
  const cutOffs = (run.metadata && run.metadata.cutOffs) || [];
  els.runMeta.innerHTML = `
    <strong>${escapeHtml(run.title || run.topic)}</strong><br />
    <span>${escapeHtml(run.id)}</span><br />
    <span>Rounds: ${escapeHtml(String(run.rounds || 0))} | Status: ${escapeHtml(run.metadata ? run.metadata.status : "unknown")}</span>
    ${cutOffs.length > 0 ? `<div class="run-cut-off" role="status">This run is not complete. ${escapeHtml(describeCutOffs(cutOffs))}</div>` : ""}
  `;

  els.roundsContainer.innerHTML = "";
  for (const round of run.roundMessages || []) {
    const fragment = els.roundTemplate.content.cloneNode(true);
    const card = fragment.querySelector(".round-card");
    card.querySelector("h3").textContent = `Round ${round.round}: ${round.stage}`;
    card.querySelector(".coordinator-line").textContent = `Coordinator: ${round.coordinatorPrompt || "n/a"}`;
    showGuidance(card, round.userInput);

    const messagesHost = card.querySelector(".messages");
    for (const message of round.messages || []) {
      const msgFrag = els.messageTemplate.content.cloneNode(true);
      const msgCard = msgFrag.querySelector(".msg-card");
      msgFrag.querySelector("h4").textContent = message.agentName || message.agentId;
      msgFrag.querySelector(".msg-time").textContent = new Date(message.timestamp).toLocaleTimeString();
      msgFrag.querySelector(".msg-content").innerHTML = renderMarkdown(message.content || "");
      addCutOffBadge(msgCard, message);
      msgCard.classList.add(agentCssClass(message.agentId));
      msgCard.dataset.round = round.round;
      msgCard.dataset.agentId = message.agentId;
      messagesHost.appendChild(msgFrag);
      const appendedMsg = messagesHost.lastElementChild;
      wireAnnotateBtn(appendedMsg, run.id, round.round, message.agentId);
    }

    if (!(round.messages || []).length) {
      const empty = document.createElement("p");
      empty.textContent = "No agent messages in this stage.";
      messagesHost.appendChild(empty);
    }

    els.roundsContainer.appendChild(fragment);
    const appendedRound = els.roundsContainer.lastElementChild;
    wireBranchBtn(appendedRound, run.id, round.round, Boolean(run.rounds) && round.round >= run.rounds);
  }

  const usage = run.metadata && run.metadata.tokenUsage;
  if (usage && usage.total_tokens > 0) {
    displayTokens(usage, run.metadata.model, run.metadata.modelUsage);
  } else {
    els.tokenSummary.classList.add("hidden");
  }

  const finalText = run.finalReport || "";
  els.finalReport.innerHTML = finalText ? renderMarkdown(finalText) : "";
  els.finalReport.classList.toggle("hidden", !finalText);
  toggleRunButtons(Boolean(finalText));

  // Evaluation panel
  if (run.metadata && run.metadata.evaluationMetrics) {
    renderMetrics(run.metadata.evaluationMetrics);
    if (run.metadata.argumentGraph) renderArgumentGraph(run.metadata.argumentGraph);
    els.evaluationPanel.classList.remove("hidden");
  } else {
    els.evaluationPanel.classList.add("hidden");
  }

  loadAnnotationsForRun(run.id);
}

function toggleRunButtons(enabled) {
  els.copyFinalBtn.disabled = !enabled;
  els.downloadFinalBtn.disabled = !enabled;
  els.downloadHtmlBtn.disabled = !enabled;
}

async function copyFinalReport() {
  if (!state.currentRun || !state.currentRun.finalReport) {
    return;
  }

  await navigator.clipboard.writeText(state.currentRun.finalReport);
  showToast("Final report copied.");
}

function downloadFinalReport() {
  if (!state.currentRun) return;
  window.open(`/api/runs/${encodeURIComponent(state.currentRun.id)}/export/md`, "_blank");
}

function downloadHtmlReport() {
  if (!state.currentRun) return;
  window.open(`/api/runs/${encodeURIComponent(state.currentRun.id)}/export/html`, "_blank");
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, {
    headers: {
      "Content-Type": "application/json"
    },
    ...options
  });

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    const error = new Error(payload.error || "Request failed.");
    error.status = response.status;
    throw error;
  }

  return payload;
}

function setStatus(text) {
  els.statusBadge.textContent = text;
}

// Item 10: Toast notifications
function showToast(message, type = "info") {
  const toast = document.createElement("div");
  toast.className = `toast toast-${type}`;
  toast.setAttribute("role", "alert");
  toast.textContent = message;
  els.toastContainer.appendChild(toast);

  requestAnimationFrame(() => toast.classList.add("show"));

  setTimeout(() => {
    toast.classList.remove("show");
    toast.addEventListener("transitionend", () => toast.remove(), { once: true });
    setTimeout(() => toast.remove(), 400);
  }, 3500);
}

function agentCssClass(agentId) {
  const map = {
    "research-synthesizer": "synth",
    "skeptical-reviewer": "skeptic",
    "innovation-strategist": "innov"
  };
  return map[agentId] || "custom";
}

// --- Run Comparison ---
async function onCompareClick(runId) {
  if (!state.compareRunId) {
    state.compareRunId = runId;
    showToast("Run selected. Click 'Compare' on another run.");
    renderHistory(_historyRuns);
    return;
  }
  if (state.compareRunId === runId) {
    state.compareRunId = null;
    renderHistory(_historyRuns);
    return;
  }
  try {
    setStatus("Comparing...");
    const data = await fetchJson(`/api/runs/compare?a=${encodeURIComponent(state.compareRunId)}&b=${encodeURIComponent(runId)}`);
    renderComparison(data);
    state.compareRunId = null;
    renderHistory(_historyRuns);
  } catch (error) {
    showToast(error.message || "Comparison failed.", "error");
  } finally {
    setStatus("Idle");
  }
}

function renderComparison(data) {
  const { runA, runB, divergenceRound } = data;
  if (divergenceRound !== null) {
    els.compareDivergence.innerHTML = `<p>Runs diverged after <strong>round ${divergenceRound}</strong></p>`;
  } else {
    els.compareDivergence.innerHTML = `<p>These runs are independent (no branch relationship).</p>`;
  }
  els.compareColA.innerHTML = renderCompareColumn(runA.run, runA.cost);
  els.compareColB.innerHTML = renderCompareColumn(runB.run, runB.cost);
  els.compareOverlay.classList.remove("hidden");
}

function renderCompareColumn(run, cost) {
  const metrics = run.metadata && run.metadata.evaluationMetrics;
  const metricsHtml = metrics ? renderCompareMetrics(metrics) : "<p>No evaluation metrics.</p>";
  const finalHtml = run.finalReport ? renderMarkdown(run.finalReport) : "<p>No final report.</p>";
  const costStr = compareCostLabel(cost, run.metadata && run.metadata.tokenUsage);
  return `
    <h3>${escapeHtml(run.title || run.topic)}</h3>
    <p class="compare-meta">${escapeHtml(run.id)}</p>
    <p class="compare-meta">Status: ${escapeHtml(run.metadata ? run.metadata.status : "unknown")} | Cost: ${costStr}</p>
    <h4>Metrics</h4>
    ${metricsHtml}
    <h4>Final Report</h4>
    <div class="compare-report">${finalHtml}</div>
  `;
}

function renderCompareMetrics(metrics) {
  const items = [
    { label: "Consensus", value: measuredScore(metrics, "consensusScore") },
    { label: "Evidence Density", value: measuredScore(metrics, "evidenceDensity") },
    { label: "Diversity", value: measuredScore(metrics, "claimDiversity") },
    { label: "Convergence", value: measuredScore(metrics, "convergenceRate") },
    { label: "Claims", value: metrics.totalClaims, raw: true },
    { label: "Edges", value: metrics.totalEdges, raw: true }
  ];
  return `<div class="compare-metrics">${items.map((m) => {
    const display = m.value == null ? "not measured" : m.raw ? m.value : `${Math.round(m.value * 100)}%`;
    const bar = m.raw || m.value == null ? "" : `<div class="metric-bar"><div class="metric-bar-fill" style="width:${Math.round(m.value * 100)}%"></div></div>`;
    return `<div class="compare-metric"><span>${m.label}</span><strong>${display}</strong>${bar}</div>`;
  }).join("")}</div>${metricNotes(metrics)}`;
}

function metricNotes(metrics) {
  return (metrics.notes || []).map((note) => `<p class="metric-note">${escapeHtml(note)}</p>`).join("");
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// --- Evaluation Rendering ---
// The next two are the same as in client/lib/utils.js.
// A score of a discussion's evaluation, or null when it was not measured. Runs
// evaluated by v0.1.22 or earlier hold stand-in numbers instead (50% consensus and
// 100% convergence when no link between claims was found, 0% when no claims were),
// so the counts decide for them.
function measuredScore(metrics, key) {
  const value = metrics[key];
  if (typeof value !== "number" || !Number.isFinite(value) || !metrics.totalClaims) return null;
  const fromLinks = key === "consensusScore" || key === "convergenceRate";
  return fromLinks && !metrics.totalEdges ? null : value;
}

// The line shown when an evaluation ends.
function evaluationDoneMessage(metrics) {
  return metrics && metrics.notes && metrics.notes.length > 0
    ? "Discussion evaluation finished, but part of it could not be measured."
    : "Discussion evaluation complete.";
}

function renderMetrics(metrics) {
  const items = [
    { label: "Consensus", value: measuredScore(metrics, "consensusScore"), pct: true },
    { label: "Evidence Density", value: measuredScore(metrics, "evidenceDensity"), pct: true },
    { label: "Claim Diversity", value: measuredScore(metrics, "claimDiversity"), pct: true },
    { label: "Convergence", value: measuredScore(metrics, "convergenceRate"), pct: true },
    { label: "Total Claims", value: metrics.totalClaims, pct: false },
    { label: "Total Edges", value: metrics.totalEdges, pct: false }
  ];
  els.metricsDisplay.innerHTML = items.map((m) => {
    const known = m.value != null;
    const display = !known ? "not measured" : m.pct ? `${Math.round(m.value * 100)}%` : String(m.value);
    const bar = m.pct && known
      ? `<div class="metric-bar"><div class="metric-bar-fill" style="width:${Math.round(m.value * 100)}%"></div></div>`
      : "";
    return `<div class="metric-card"><div class="metric-label">${escapeHtml(m.label)}</div><div class="metric-value${known ? "" : " unmeasured"}">${display}</div>${bar}</div>`;
  }).join("") + metricNotes(metrics);
}

function renderArgumentGraph(graph) {
  const canvas = els.graphCanvas;
  const ctx = canvas.getContext("2d");
  const W = canvas.width;
  const H = canvas.height;

  const nodes = (graph.nodes || []).slice(0, 50);
  const edges = graph.edges || [];
  if (nodes.length === 0) { ctx.clearRect(0, 0, W, H); return; }

  // Assign colors by agent
  const agentColors = {};
  const palette = ["#1f7a5a", "#97410e", "#425bb3", "#585068", "#6b7280", "#0e5a7a", "#8b5cf6", "#d97706"];
  let ci = 0;
  for (const n of nodes) {
    if (!agentColors[n.agentId]) agentColors[n.agentId] = palette[ci++ % palette.length];
  }

  // Initialize positions randomly
  const sim = nodes.map((n, i) => ({
    ...n,
    x: W * 0.2 + Math.random() * W * 0.6,
    y: H * 0.2 + Math.random() * H * 0.6,
    vx: 0, vy: 0,
    idx: i
  }));
  const idMap = {};
  sim.forEach((n, i) => { idMap[n.id] = i; });

  // Simple force simulation
  const ITERATIONS = 120;
  for (let iter = 0; iter < ITERATIONS; iter++) {
    const alpha = 1 - iter / ITERATIONS;
    // Repulsion between all nodes
    for (let i = 0; i < sim.length; i++) {
      for (let j = i + 1; j < sim.length; j++) {
        let dx = sim[j].x - sim[i].x;
        let dy = sim[j].y - sim[i].y;
        let dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const force = (800 * alpha) / (dist * dist);
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        sim[i].vx -= fx; sim[i].vy -= fy;
        sim[j].vx += fx; sim[j].vy += fy;
      }
    }
    // Edge attraction
    for (const edge of edges) {
      const si = idMap[edge.source];
      const ti = idMap[edge.target];
      if (si === undefined || ti === undefined) continue;
      let dx = sim[ti].x - sim[si].x;
      let dy = sim[ti].y - sim[si].y;
      let dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const force = (dist - 80) * 0.02 * alpha;
      const fx = (dx / dist) * force;
      const fy = (dy / dist) * force;
      sim[si].vx += fx; sim[si].vy += fy;
      sim[ti].vx -= fx; sim[ti].vy -= fy;
    }
    // Gravity toward center
    for (const n of sim) {
      n.vx += (W / 2 - n.x) * 0.005 * alpha;
      n.vy += (H / 2 - n.y) * 0.005 * alpha;
    }
    // Apply velocity with damping
    for (const n of sim) {
      n.vx *= 0.6; n.vy *= 0.6;
      n.x += n.vx; n.y += n.vy;
      n.x = Math.max(20, Math.min(W - 20, n.x));
      n.y = Math.max(20, Math.min(H - 20, n.y));
    }
  }

  // Draw
  ctx.clearRect(0, 0, W, H);

  // Edges
  const edgeColors = { supports: "#22c55e", contradicts: "#ef4444", extends: "#3b82f6" };
  for (const edge of edges) {
    const si = idMap[edge.source];
    const ti = idMap[edge.target];
    if (si === undefined || ti === undefined) continue;
    ctx.beginPath();
    ctx.moveTo(sim[si].x, sim[si].y);
    ctx.lineTo(sim[ti].x, sim[ti].y);
    ctx.strokeStyle = edgeColors[edge.type] || "#999";
    ctx.lineWidth = 1.5;
    ctx.globalAlpha = 0.5;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // Nodes
  const confRadius = { high: 10, medium: 7, low: 5 };
  for (const n of sim) {
    const r = confRadius[n.confidence] || 7;
    ctx.beginPath();
    ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
    ctx.fillStyle = agentColors[n.agentId] || "#6b7280";
    ctx.fill();
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  // Legend
  ctx.font = "11px sans-serif";
  let lx = 10, ly = H - 10;
  for (const [type, color] of Object.entries(edgeColors)) {
    ctx.beginPath(); ctx.moveTo(lx, ly - 4); ctx.lineTo(lx + 18, ly - 4);
    ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.stroke();
    ctx.fillStyle = "#333"; ctx.fillText(type, lx + 22, ly);
    lx += ctx.measureText(type).width + 36;
  }

  // Store sim for tooltip
  canvas._simNodes = sim;
  canvas._agentColors = agentColors;

  // Hover tooltip
  canvas.onmousemove = (e) => {
    const rect = canvas.getBoundingClientRect();
    const scaleX = W / rect.width;
    const scaleY = H / rect.height;
    const mx = (e.clientX - rect.left) * scaleX;
    const my = (e.clientY - rect.top) * scaleY;
    let hit = null;
    for (const n of canvas._simNodes) {
      const dx = mx - n.x, dy = my - n.y;
      if (dx * dx + dy * dy < 144) { hit = n; break; }
    }
    if (hit) {
      els.graphTooltip.textContent = `[${hit.type}] ${hit.text}`;
      els.graphTooltip.style.left = `${e.clientX - canvas.parentElement.getBoundingClientRect().left + 12}px`;
      els.graphTooltip.style.top = `${e.clientY - canvas.parentElement.getBoundingClientRect().top - 20}px`;
      els.graphTooltip.classList.remove("hidden");
    } else {
      els.graphTooltip.classList.add("hidden");
    }
  };
  canvas.onmouseleave = () => els.graphTooltip.classList.add("hidden");
}
