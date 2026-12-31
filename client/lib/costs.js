export const PRICING = {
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

// The price of a call whose prompt is over LONG_PROMPT_TOKENS, for models that
// charge more for it. Kept the same as src/services/costCalculator.js.
export const LONG_PROMPT_PRICING = {
  "claude-haiku-5-5": { input: 0.50, output: 2.50 }
};
export const LONG_PROMPT_TOKENS = 100000;

// The price-table entry for a model id, or null when it has none.
function pricingIdFor(model) {
  if (!model) return null;
  const key = String(model).toLowerCase();
  if (PRICING[key]) return key;
  // A dated version of a listed model has its price: "gpt-4.1-mini-2025-04-14" is
  // "gpt-4.1-mini". Any other ending is another model (o3-pro is not o3) and is
  // named as not priced rather than costed at the wrong price.
  const undated = key.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/, "");
  return PRICING[undated] ? undated : null;
}

export function clientCalculateCost(model, usage) {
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

// A whole run's cost, each call at the price of the model that served it, as the
// server's calculateRunCost does: modelUsage (run.metadata.modelUsage) holds the
// calls made on a model other than the run's own; the rest was on the run's model.
export function clientRunCost(model, usage, modelUsage) {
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

// The models among a run's calls that used tokens but have no price on record,
// as the server's unpricedModels: the cost above leaves their tokens out.
export function clientUnpricedModels(model, usage, modelUsage) {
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
  // No model known yet (the first reply of a run has not come in): not "unpriced".
  if (model && used(rest) && !pricingIdFor(model)) out.unshift(model);
  return out;
}

// A run's cost as one line, as the server's formatRunCost: "~$0.22", "~$0.22 +
// gpt-5 tokens not priced", "not available (gpt-5 tokens not priced)", or "".
export function runCostLabel(cost, unpriced) {
  const note = unpriced && unpriced.length > 0 ? `${unpriced.join(", ")} tokens not priced` : "";
  const text = formatCost(cost);
  if (text) return note ? `${text} + ${note}` : text;
  return note ? `not available (${note})` : "";
}

// Adds one call's usage to a running total, counting a long prompt the same
// way the server does (src/orchestrator/discussionOrchestrator.js).
export function addUsage(totals, usage) {
  const out = {
    input_tokens: (totals.input_tokens || 0) + (usage.input_tokens || 0),
    output_tokens: (totals.output_tokens || 0) + (usage.output_tokens || 0),
    total_tokens: (totals.total_tokens || 0) + (usage.total_tokens || 0),
    long_input_tokens: totals.long_input_tokens || 0,
    long_output_tokens: totals.long_output_tokens || 0
  };
  if ((usage.input_tokens || 0) > LONG_PROMPT_TOKENS) {
    out.long_input_tokens += usage.input_tokens;
    out.long_output_tokens += usage.output_tokens || 0;
  }
  return out;
}

// A run total from the server, with the long-prompt counts kept.
export function usageTotals(usage) {
  return {
    input_tokens: usage.input_tokens || 0,
    output_tokens: usage.output_tokens || 0,
    total_tokens: usage.total_tokens || 0,
    long_input_tokens: usage.long_input_tokens || 0,
    long_output_tokens: usage.long_output_tokens || 0
  };
}

export function formatCost(cost) {
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost === 0) return "";
  if (cost < 0.01) return `~$${cost.toFixed(4)}`;
  return `~$${cost.toFixed(2)}`;
}

// The cost line in the comparison view. The server sends { totalCost, ... };
// a run that used no tokens (it failed before any model call) costs nothing and
// says so; tokens with no price on record (an unlisted model) show "N/A".
export function compareCostLabel(cost, usage) {
  if (cost == null) return "N/A";
  const total = typeof cost === "number" ? cost : cost.totalCost;
  if (typeof total !== "number" || !Number.isFinite(total)) return "N/A";
  if (total === 0) return usage && usage.total_tokens > 0 ? "N/A" : "$0.00";
  const unpriced = typeof cost === "object" && Array.isArray(cost.unpricedModels) ? cost.unpricedModels : [];
  return unpriced.length > 0 ? `${formatCost(total)} + ${unpriced.join(", ")} tokens not priced` : formatCost(total);
}
