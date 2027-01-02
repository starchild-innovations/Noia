const PRICING = {
  // OpenAI — price per 1M tokens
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
  // Anthropic
  "claude-opus-5-6": { input: 4.00, output: 20.00 },
  "claude-sonnet-5-6": { input: 2.00, output: 10.00 },
  "claude-opus-5-5": { input: 4.00, output: 20.00 },
  "claude-sonnet-5-5": { input: 2.00, output: 10.00 },
  // Haiku 5.5: prompts up to 100K tokens; longer ones in LONG_PROMPT_PRICING.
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
  "claude-3-opus-20240229": { input: 15.00, output: 75.00 },
  // Embeddings
  "text-embedding-3-small": { input: 0.02, output: 0 },
  "text-embedding-3-large": { input: 0.13, output: 0 }
};

// The price of a call whose prompt is over LONG_PROMPT_TOKENS, for models that charge more for one.
const LONG_PROMPT_PRICING = {
  "claude-haiku-5-5": { input: 0.50, output: 2.50 }
};

function pricingKey(model) {
  if (!model) return null;
  const key = model.toLowerCase();
  if (PRICING[key]) return key;

  // A dated version of a listed model has its price: "gpt-4.1-mini-2025-04-14" is
  // "gpt-4.1-mini". Any other ending is another model (o3-pro is not o3) and is
  // named as not priced rather than costed at the wrong price.
  const undated = key.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/, "");
  return PRICING[undated] ? undated : null;
}

function getModelPricing(model) {
  const key = pricingKey(model);
  return key ? PRICING[key] : null;
}

// A call whose prompt is longer than this is counted in long_input_tokens /
// long_output_tokens as well, for models with a higher price for long prompts.
const LONG_PROMPT_TOKENS = 100_000;

function calculateCost(model, usage) {
  const pricing = getModelPricing(model);
  if (!pricing || !usage) return { inputCost: 0, outputCost: 0, totalCost: 0 };

  const input = usage.input_tokens || 0;
  const output = usage.output_tokens || 0;
  const long = LONG_PROMPT_PRICING[pricingKey(model)];
  const longIn = long ? Math.min(usage.long_input_tokens || 0, input) : 0;
  const longOut = long ? Math.min(usage.long_output_tokens || 0, output) : 0;
  const inputCost = ((input - longIn) * pricing.input + (long ? longIn * long.input : 0)) / 1_000_000;
  const outputCost = ((output - longOut) * pricing.output + (long ? longOut * long.output : 0)) / 1_000_000;
  return {
    inputCost: Math.round(inputCost * 1_000_000) / 1_000_000,
    outputCost: Math.round(outputCost * 1_000_000) / 1_000_000,
    totalCost: Math.round((inputCost + outputCost) * 1_000_000) / 1_000_000
  };
}

const USAGE_FIELDS = ["input_tokens", "output_tokens", "total_tokens", "long_input_tokens", "long_output_tokens"];

// A run's usage split by the model that served it. modelUsage (run.metadata.modelUsage)
// holds the calls made on a model other than the run's own, for example an agent
// with its own model setting; the rest of the run's usage was on the run's model.
// Runs saved before modelUsage existed have none, and count wholly at the run's model.
function splitUsageByModel(model, usage, modelUsage) {
  if (!usage) return [];
  const rest = { ...usage };
  const parts = [];
  for (const [other, part] of Object.entries(modelUsage && typeof modelUsage === "object" ? modelUsage : {})) {
    if (!part || other === model) continue;
    for (const field of USAGE_FIELDS) {
      if (rest[field] !== undefined) rest[field] = Math.max(0, (rest[field] || 0) - (part[field] || 0));
    }
    parts.push([other, part]);
  }
  return [[model, rest], ...parts];
}

// The models among a run's calls that used tokens but have no price on record
// (for example an agent set to a model the table does not list). Their tokens
// are not in the run's cost, so the cost is only part of what was spent.
function unpricedModels(model, usage, modelUsage) {
  return splitUsageByModel(model, usage, modelUsage)
    .filter(([m, u]) => u && ((u.input_tokens || 0) + (u.output_tokens || 0)) > 0 && !getModelPricing(m))
    .map(([m]) => m || "unknown model");
}

// What a whole run cost, each call at the price of the model that served it.
// unpricedModels is set when some calls were on a model with no price: the
// cost then leaves their tokens out (see formatRunCost).
function calculateRunCost(model, usage, modelUsage) {
  const parts = splitUsageByModel(model, usage, modelUsage);
  let result;
  if (parts.length <= 1) {
    result = calculateCost(model, usage);
  } else {
    const sum = { inputCost: 0, outputCost: 0, totalCost: 0 };
    for (const [m, u] of parts) {
      const cost = calculateCost(m, u);
      sum.inputCost += cost.inputCost;
      sum.outputCost += cost.outputCost;
    }
    const round = (n) => Math.round(n * 1_000_000) / 1_000_000;
    result = { inputCost: round(sum.inputCost), outputCost: round(sum.outputCost), totalCost: round(sum.inputCost + sum.outputCost) };
  }
  const unpriced = unpricedModels(model, usage, modelUsage);
  if (unpriced.length > 0) result.unpricedModels = unpriced;
  return result;
}

// A run's cost as one line: "~$0.22"; "~$0.22 + gpt-5 tokens not priced" when
// some calls were on a model with no price on record; "not available (gpt-5
// tokens not priced)" when none had a price; "" when nothing was spent.
// `escapeName` escapes the model names (they are free text) for Markdown or HTML.
function formatRunCost(cost, escapeName = (name) => name) {
  if (!cost) return "";
  const unpriced = Array.isArray(cost.unpricedModels) ? cost.unpricedModels : [];
  const note = unpriced.length > 0 ? `${unpriced.map((m) => escapeName(m)).join(", ")} tokens not priced` : "";
  if (cost.totalCost > 0) return note ? `${formatCost(cost.totalCost)} + ${note}` : formatCost(cost.totalCost);
  return note ? `not available (${note})` : "";
}

function estimateRunCost(model, topicLength, rounds, agentCount) {
  const pricing = getModelPricing(model);
  if (!pricing) return { estimatedCost: 0, breakdown: null };

  const charsPerToken = 4;
  const baseTopicTokens = Math.ceil(topicLength / charsPerToken);
  const systemPromptTokens = 500;
  const outputPerAgent = 800;
  const summaryTokens = 500;
  // The agents debate in every round but the last, which is the final report.
  const debateRounds = rounds - 1;

  let totalInput = 0;
  let totalOutput = 0;

  // What each agent is sent of the others' replies, as in the orchestrator
  // (collectPeerMessages): the newest six replies, or, once there is a summary of
  // the earlier rounds, that summary and the round just before in full.
  for (let r = 1; r <= debateRounds; r++) {
    const summarized = r >= 4;
    const peers = (agentCount - 1) * (summarized ? 1 : r - 1);
    const peerTokens = summarized ? summaryTokens + peers * outputPerAgent : Math.min(6, peers) * outputPerAgent;
    totalInput += (baseTopicTokens + systemPromptTokens + peerTokens) * agentCount;
    totalOutput += outputPerAgent * agentCount;
    if (summarized) {
      // That summary was one call over every reply up to two rounds before.
      totalInput += 100 + (r - 2) * agentCount * outputPerAgent;
      totalOutput += summaryTokens;
    }
  }

  // The final report reads the whole debate.
  const debateOutput = debateRounds * agentCount * outputPerAgent;
  totalInput += baseTopicTokens + debateOutput + systemPromptTokens;
  totalOutput += 2000;

  // After the debate: title, one memory update per agent, claim extraction
  // per message, and the argument graph (one call over 50 claims at most).
  const messages = debateRounds * agentCount;
  totalInput += 200 + agentCount * (debateRounds * outputPerAgent + 300) + messages * (outputPerAgent + 150) + 100 + Math.min(50, messages * 4) * 60;
  totalOutput += 60 + agentCount * 150 + messages * 300 + 800;

  const inputCost = (totalInput / 1_000_000) * pricing.input;
  const outputCost = (totalOutput / 1_000_000) * pricing.output;
  const estimatedCost = Math.round((inputCost + outputCost) * 1_000_000) / 1_000_000;

  return {
    estimatedCost,
    breakdown: {
      estimatedInputTokens: totalInput,
      estimatedOutputTokens: totalOutput,
      inputCost: Math.round(inputCost * 1_000_000) / 1_000_000,
      outputCost: Math.round(outputCost * 1_000_000) / 1_000_000
    }
  };
}

function formatCost(cost) {
  if (cost === 0) return "$0.00";
  if (cost < 0.01) return `~$${cost.toFixed(4)}`;
  return `~$${cost.toFixed(2)}`;
}

module.exports = { PRICING, LONG_PROMPT_PRICING, LONG_PROMPT_TOKENS, getModelPricing, calculateCost, calculateRunCost, unpricedModels, splitUsageByModel, estimateRunCost, formatCost, formatRunCost };
