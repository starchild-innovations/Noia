export function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function agentCssClass(agentId) {
  const map = {
    "research-synthesizer": "synth",
    "skeptical-reviewer": "skeptic",
    "innovation-strategist": "innov"
  };
  return map[agentId] || "custom";
}

// One line naming the replies that stopped before they were finished, by reason.
// The same wording as describeCutOffs in src/utils/cutOff.js.
export function describeCutOffs(cutOffs) {
  const byReason = new Map();
  for (const c of cutOffs || []) byReason.set(c.reason, [...(byReason.get(c.reason) || []), c.what]);
  return [...byReason].map(([reason, whats]) => `Cut off because ${reason}: ${whats.join("; ")}.`).join(" ");
}

// The stages field as a list (null when empty), or `error` when the text is not
// a JSON list. A template is not saved with unreadable stages left out.
export function readStagesField(raw) {
  const text = String(raw || "").trim();
  if (!text) return { stages: null };
  try {
    const stages = JSON.parse(text);
    if (Array.isArray(stages)) return { stages };
  } catch { /* reported below */ }
  return { error: "Not saved: the stages field is not a valid JSON list. Fix it or clear it, then save again." };
}

// A score of a discussion's evaluation, or null when it was not measured. Runs
// evaluated by v0.1.22 or earlier hold stand-in numbers instead (50% consensus and
// 100% convergence when no link between claims was found, 0% when no claims were),
// so the counts decide for them.
export function measuredScore(metrics, key) {
  const value = metrics[key];
  if (typeof value !== "number" || !Number.isFinite(value) || !metrics.totalClaims) return null;
  const fromLinks = key === "consensusScore" || key === "convergenceRate";
  return fromLinks && !metrics.totalEdges ? null : value;
}

// The line shown when an evaluation ends.
export function evaluationDoneMessage(metrics) {
  const failed = ((metrics && metrics.notes) || []).some((note) => !note.startsWith("The scores use "));
  return failed
    ? "Discussion evaluation finished, but part of it could not be measured."
    : "Discussion evaluation complete.";
}

// The Tavily search before a run failed: the run goes on without its results.
export function researchFailedMessage(reason) {
  return `This discussion has no background research from the web: ${reason}.`;
}

// The days with runs among the last `days` calendar days, today included, newest
// first. The server groups runs by UTC date ("2027-01-02"), so the days are UTC too.
export function recentDays(byDay, days = 30, now = new Date()) {
  const first = new Date(now.getTime() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  return Object.entries(byDay || {})
    .filter(([day]) => day >= first)
    .sort((a, b) => b[0].localeCompare(a[0]));
}

// What the Share button did. `openBecause` is set when the template is listed for
// everyone whether it is shared or not, so that nobody takes it for hidden.
export function shareMessage({ shared, openBecause }) {
  if (openBecause) return `Template ${shared ? "marked as shared" : "no longer marked as shared"}. Everyone can see it either way, because ${openBecause}.`;
  return shared ? "Template shared with all users." : "Template unshared.";
}

// Source addresses come from web searches: only plain web links become links.
export function isWebUrl(value) {
  return typeof value === "string" && /^https?:\/\//i.test(value);
}
