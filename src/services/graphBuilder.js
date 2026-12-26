const { logger } = require("../utils/logger");
const { readJsonArray } = require("./claimExtractor");

// The graph's `linksMeasured` is false when the links between claims could not be
// worked out; `notes` then gets a line for the reader (see extractClaims).
async function buildArgumentGraph(claims, llmService, override = {}, onUsage = null, notes = null) {
  if (!claims || claims.length === 0) {
    return { nodes: [], edges: [] };
  }

  // Limit claims for LLM processing
  const limitedClaims = claims.slice(0, 50);
  const nodes = limitedClaims.map((c) => ({
    id: c.id,
    text: c.text,
    type: c.type,
    confidence: c.confidence,
    agentId: c.sourceAgentId,
    round: c.sourceRound
  }));

  let edges = [];
  let linksMeasured = true;
  try {
    const claimList = limitedClaims.map((c, i) => `${i + 1}. [${c.id}] (${c.sourceAgentId}, R${c.sourceRound}): ${c.text}`).join("\n");

    const result = await llmService.generate({
      systemPrompt: "You identify relationships between scientific claims. Return ONLY a JSON array. Each element: {\"source\": \"claim-id\", \"target\": \"claim-id\", \"type\": \"supports|contradicts|extends\"}. Only include clear, meaningful relationships. If uncertain, omit.",
      userPrompt: `Identify relationships between these claims:\n\n${claimList}`,
      override: { ...override, maxOutputTokens: 800 }
    });
    if (onUsage) onUsage(result.usage, result.model);

    const answer = readJsonArray(result.text);
    if (!answer) throw new Error(result.cutOff || "the model's answer was not a list");
    edges = usableEdges(answer, limitedClaims);
  } catch (err) {
    linksMeasured = false;
    if (notes) notes.push(`The links between claims could not be worked out: ${String(err.message).replace(/[.\s]+$/, "")}.`);
    logger.warn("Graph edge detection failed", { error: err.message });
  }

  return { nodes, edges, linksMeasured };
}

function usableEdges(list, claims) {
  const validIds = new Set(claims.map((c) => c.id));
  return list
    .filter((e) => e && validIds.has(e.source) && validIds.has(e.target) && e.source !== e.target)
    .filter((e) => ["supports", "contradicts", "extends"].includes(e.type))
    .map((e) => ({ source: e.source, target: e.target, type: e.type }));
}

// A score is null when there was nothing to measure it from: no claims were
// found, the links could not be worked out, or no link says who agrees with whom.
// The pages show null as "not measured".
function computeMetrics(graph, run) {
  const { nodes, edges } = graph;
  const linksMeasured = graph.linksMeasured !== false;
  if (!nodes || nodes.length === 0) {
    return {
      consensusScore: null,
      evidenceDensity: null,
      claimDiversity: null,
      convergenceRate: null,
      totalClaims: 0,
      totalEdges: 0,
      claimsByAgent: {},
      claimsByRound: {}
    };
  }

  const supporting = edges.filter((e) => e.type === "supports").length;
  const contradicting = edges.filter((e) => e.type === "contradicts").length;
  const consensusScore = supporting + contradicting > 0 ? supporting / (supporting + contradicting) : null;

  const evidenceClaims = nodes.filter((n) => n.type === "evidence").length;
  const evidenceDensity = nodes.length > 0 ? evidenceClaims / nodes.length : 0;

  // Claim diversity: how many different types each agent uses, normalized
  const agentTypes = {};
  for (const node of nodes) {
    if (!agentTypes[node.agentId]) agentTypes[node.agentId] = new Set();
    agentTypes[node.agentId].add(node.type);
  }
  const maxTypes = 4;
  const avgTypesPerAgent = Object.values(agentTypes).reduce((sum, s) => sum + s.size, 0) / Math.max(Object.keys(agentTypes).length, 1);
  const claimDiversity = avgTypesPerAgent / maxTypes;

  // Convergence rate: contradiction ratio in early vs late rounds
  const rounds = [...new Set(nodes.map((n) => n.round))].sort((a, b) => a - b);
  let convergenceRate = null;
  if (rounds.length >= 2 && edges.length > 0) {
    const midpoint = rounds[Math.floor(rounds.length / 2)];
    const earlyNodeIds = new Set(nodes.filter((n) => n.round <= midpoint).map((n) => n.id));
    const lateNodeIds = new Set(nodes.filter((n) => n.round > midpoint).map((n) => n.id));
    const earlyContradictions = edges.filter((e) => e.type === "contradicts" && (earlyNodeIds.has(e.source) || earlyNodeIds.has(e.target))).length;
    const lateContradictions = edges.filter((e) => e.type === "contradicts" && (lateNodeIds.has(e.source) || lateNodeIds.has(e.target))).length;
    if (earlyContradictions > 0) {
      convergenceRate = 1 - (lateContradictions / earlyContradictions);
    } else {
      convergenceRate = lateContradictions === 0 ? 1 : 0;
    }
    convergenceRate = Math.max(0, Math.min(1, convergenceRate));
  }

  const claimsByAgent = {};
  const claimsByRound = {};
  for (const node of nodes) {
    claimsByAgent[node.agentId] = (claimsByAgent[node.agentId] || 0) + 1;
    claimsByRound[node.round] = (claimsByRound[node.round] || 0) + 1;
  }

  const round2 = (n) => (n === null ? null : Math.round(n * 100) / 100);
  return {
    consensusScore: round2(consensusScore),
    evidenceDensity: Math.round(evidenceDensity * 100) / 100,
    claimDiversity: Math.round(claimDiversity * 100) / 100,
    convergenceRate: round2(convergenceRate),
    totalClaims: nodes.length,
    totalEdges: linksMeasured ? edges.length : null,
    claimsByAgent,
    claimsByRound
  };
}

module.exports = { buildArgumentGraph, computeMetrics };
