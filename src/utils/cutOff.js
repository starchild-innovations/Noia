// A model can stop before its reply is finished: at the length limit, or because
// the provider's content filter stepped in. The text so far is kept, and these
// helpers say that it is unfinished wherever it is shown, saved or exported.
//
// A reply's `cutOff` is null when it finished, otherwise the reason in words,
// written to follow "Cut off: ".

const LENGTH_LIMIT = "the reply reached its length limit";
const CONTENT_FILTER = "the provider's content filter stopped the reply";
const ENDED_EARLY = "the provider ended the reply early";

// OpenAI Responses API: status "incomplete" with a reason.
function openaiCutOff(response) {
  if (!response || response.status !== "incomplete") return null;
  const reason = response.incomplete_details && response.incomplete_details.reason;
  if (reason === "max_output_tokens") return LENGTH_LIMIT;
  if (reason === "content_filter") return CONTENT_FILTER;
  return ENDED_EARLY;
}

// Claude: the stop reason. A refusal is handled before this, as an error.
function anthropicCutOff(message) {
  const reason = message && message.stop_reason;
  if (reason === "max_tokens" || reason === "model_context_window_exceeded") return LENGTH_LIMIT;
  if (reason === "pause_turn") return ENDED_EARLY;
  return null;
}

// Puts a line where the text stops, so a copy, an export or the next agent's
// prompt cannot pass the reply off as finished.
function markCutOff(text, cutOff) {
  const source = String(text || "").trim();
  if (!cutOff || !source) return source;
  // A code block that was still open would swallow everything after it.
  const fences = source.match(/^[ \t]*```/gm) || [];
  const closed = fences.length % 2 === 1 ? `${source}\n\`\`\`` : source;
  return `${closed}\n\n[Cut off here: ${cutOff}.]`;
}

// Which replies of these rounds were cut off, for the list at the top of a run.
function cutOffReplies(roundMessages) {
  const list = [];
  for (const round of roundMessages || []) {
    for (const message of round.messages || []) {
      if (message.cutOff) {
        list.push({ what: `${message.agentName || message.agentId}, round ${round.round}`, reason: message.cutOff });
      }
    }
  }
  return list;
}

// One line naming them, grouped by reason. Empty when every reply was finished.
function describeCutOffs(cutOffs) {
  const byReason = new Map();
  for (const c of cutOffs || []) byReason.set(c.reason, [...(byReason.get(c.reason) || []), c.what]);
  return [...byReason].map(([reason, whats]) => `Cut off because ${reason}: ${whats.join("; ")}.`).join(" ");
}

module.exports = { openaiCutOff, anthropicCutOff, markCutOff, cutOffReplies, describeCutOffs };
