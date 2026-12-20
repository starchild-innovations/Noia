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

// Source addresses come from web searches: only plain web links become links.
export function isWebUrl(value) {
  return typeof value === "string" && /^https?:\/\//i.test(value);
}
