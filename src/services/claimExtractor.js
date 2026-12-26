const { randomUUID } = require("crypto");
const { logger } = require("../utils/logger");

// `notes` is a list the evaluation shows to the reader: a line is added when some
// replies could not be read, so the figures do not pass for the whole discussion.
async function extractClaims(run, llmService, override = {}, onUsage = null, isCancelled = null, notes = null) {
  const claims = [];
  let read = 0;
  const problems = [];

  for (const round of run.roundMessages || []) {
    if (round.stage === "final-synthesis") continue;

    for (const msg of round.messages || []) {
      if (!msg.content || msg.error) continue;
      // A cancelled run makes no further model calls.
      if (isCancelled && isCancelled()) return claims;

      try {
        const result = await llmService.generate({
          systemPrompt: "You extract claims from scientific discussion responses. Return ONLY a JSON array. Each element: {\"text\": \"claim statement (1-2 sentences)\", \"type\": \"position|evidence|objection|proposal\", \"confidence\": \"high|medium|low\"}. If no clear claims, return [].",
          userPrompt: `Extract key claims from this agent response:\n\n${msg.content.slice(0, 3000)}`,
          override: { ...override, maxOutputTokens: 500 }
        });
        if (onUsage) onUsage(result.usage, result.model);

        const parsed = readJsonArray(result.text);
        if (!parsed) throw new Error(result.cutOff || "the model's answer was not a list");
        read += 1;
        for (const item of parsed) {
          claims.push({
            id: `claim-${randomUUID().slice(0, 8)}`,
            text: String(item.text || "").slice(0, 200),
            type: ["position", "evidence", "objection", "proposal"].includes(item.type) ? item.type : "position",
            confidence: ["high", "medium", "low"].includes(item.confidence) ? item.confidence : "medium",
            sourceAgentId: msg.agentId,
            sourceRound: round.round,
            sourceStage: round.stage
          });
        }
      } catch (err) {
        problems.push(err.message);
        logger.warn("Claim extraction failed for message", { agentId: msg.agentId, round: round.round, error: err.message });
      }
    }
  }

  if (notes && problems.length > 0) {
    const reason = String(problems[0]).replace(/[.\s]+$/, "");
    notes.push(`Claims could not be read from ${problems.length} of ${read + problems.length} replies: ${reason}.`);
  }
  return claims;
}

function parseJsonArray(text) {
  return readJsonArray(text) || [];
}

// The list in a model's answer, or null when there is none to read (an answer
// that was cut off, or that is not a list). An empty list is an answer.
function readJsonArray(text) {
  if (!text) return null;
  // Strip markdown code fences
  let cleaned = text.replace(/```json?\s*/g, "").replace(/```/g, "").trim();
  // Find the array
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start === -1 || end === -1) return null;
  try {
    const arr = JSON.parse(cleaned.slice(start, end + 1));
    return Array.isArray(arr) ? arr : null;
  } catch {
    return null;
  }
}

module.exports = { extractClaims, parseJsonArray, readJsonArray };
