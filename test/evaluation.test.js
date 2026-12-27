const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { computeMetrics, buildArgumentGraph } = require("../src/services/graphBuilder");
const { parseJsonArray, extractClaims } = require("../src/services/claimExtractor");

describe("computeMetrics", () => {
  it("measures nothing for an empty graph", () => {
    const metrics = computeMetrics({ nodes: [], edges: [] }, {});
    assert.strictEqual(metrics.consensusScore, null);
    assert.strictEqual(metrics.evidenceDensity, null);
    assert.strictEqual(metrics.totalClaims, 0);
    assert.strictEqual(metrics.totalEdges, 0);
  });

  it("computes consensus score from supports vs contradicts", () => {
    const nodes = [
      { id: "c1", type: "position", agentId: "a1", round: 1 },
      { id: "c2", type: "position", agentId: "a2", round: 1 },
      { id: "c3", type: "position", agentId: "a3", round: 1 }
    ];
    const edges = [
      { source: "c1", target: "c2", type: "supports" },
      { source: "c1", target: "c3", type: "supports" },
      { source: "c2", target: "c3", type: "contradicts" }
    ];
    const metrics = computeMetrics({ nodes, edges }, {});
    // 2 supports / (2 supports + 1 contradicts) = 0.67
    assert.strictEqual(metrics.consensusScore, 0.67);
    assert.strictEqual(metrics.totalClaims, 3);
    assert.strictEqual(metrics.totalEdges, 3);
  });

  it("computes evidence density", () => {
    const nodes = [
      { id: "c1", type: "evidence", agentId: "a1", round: 1 },
      { id: "c2", type: "position", agentId: "a1", round: 1 },
      { id: "c3", type: "evidence", agentId: "a2", round: 1 },
      { id: "c4", type: "objection", agentId: "a2", round: 1 }
    ];
    const metrics = computeMetrics({ nodes, edges: [] }, {});
    // 2 evidence / 4 total = 0.5
    assert.strictEqual(metrics.evidenceDensity, 0.5);
  });

  it("computes claim diversity across agents", () => {
    const nodes = [
      { id: "c1", type: "position", agentId: "a1", round: 1 },
      { id: "c2", type: "evidence", agentId: "a1", round: 1 },
      { id: "c3", type: "objection", agentId: "a1", round: 1 },
      { id: "c4", type: "proposal", agentId: "a1", round: 1 },
      { id: "c5", type: "position", agentId: "a2", round: 1 },
      { id: "c6", type: "evidence", agentId: "a2", round: 1 }
    ];
    const metrics = computeMetrics({ nodes, edges: [] }, {});
    // agent a1: 4 types, agent a2: 2 types => avg = 3, diversity = 3/4 = 0.75
    assert.strictEqual(metrics.claimDiversity, 0.75);
  });

  it("computes convergence rate with decreasing contradictions", () => {
    const nodes = [
      { id: "c1", type: "position", agentId: "a1", round: 1 },
      { id: "c2", type: "position", agentId: "a2", round: 1 },
      { id: "c3", type: "position", agentId: "a1", round: 2 },
      { id: "c4", type: "position", agentId: "a2", round: 2 }
    ];
    const edges = [
      { source: "c1", target: "c2", type: "contradicts" },
      { source: "c3", target: "c4", type: "supports" }
    ];
    const metrics = computeMetrics({ nodes, edges }, {});
    // Early (round 1): 1 contradiction, Late (round 2): 0 contradictions
    // convergenceRate = 1 - (0/1) = 1
    assert.strictEqual(metrics.convergenceRate, 1);
  });

  it("does not make up a consensus or convergence when no link was found", () => {
    const nodes = [
      { id: "c1", type: "position", agentId: "a1", round: 1 }
    ];
    const metrics = computeMetrics({ nodes, edges: [] }, {});
    assert.strictEqual(metrics.consensusScore, null);
    assert.strictEqual(metrics.convergenceRate, null);
    assert.strictEqual(metrics.totalEdges, 0);
  });

  it("tracks claims by agent and round", () => {
    const nodes = [
      { id: "c1", type: "position", agentId: "a1", round: 1 },
      { id: "c2", type: "evidence", agentId: "a1", round: 2 },
      { id: "c3", type: "position", agentId: "a2", round: 1 }
    ];
    const metrics = computeMetrics({ nodes, edges: [] }, {});
    assert.deepStrictEqual(metrics.claimsByAgent, { a1: 2, a2: 1 });
    assert.deepStrictEqual(metrics.claimsByRound, { 1: 2, 2: 1 });
  });
});

describe("parseJsonArray", () => {
  it("parses valid JSON array", () => {
    const result = parseJsonArray('[{"text":"hello","type":"position"}]');
    assert.strictEqual(result.length, 1);
    assert.strictEqual(result[0].text, "hello");
  });

  it("handles markdown code fences", () => {
    const result = parseJsonArray('```json\n[{"text":"a"}]\n```');
    assert.strictEqual(result.length, 1);
  });

  it("returns empty for null/empty input", () => {
    assert.deepStrictEqual(parseJsonArray(null), []);
    assert.deepStrictEqual(parseJsonArray(""), []);
  });

  it("returns empty for invalid JSON", () => {
    assert.deepStrictEqual(parseJsonArray("not json at all"), []);
  });

  it("returns empty for non-array JSON", () => {
    assert.deepStrictEqual(parseJsonArray('{"key": "value"}'), []);
  });
});

describe("An evaluation whose model calls failed or were cut off", () => {
  const claims = [1, 2].map((round) => ({ id: `claim-${round}`, text: "t", type: "evidence", confidence: "high", sourceAgentId: `a${round}`, sourceRound: round }));
  const answering = (reply) => ({ generate: async () => { if (reply instanceof Error) throw reply; return { usage: null, ...reply }; } });
  const run = {
    roundMessages: [{ round: 1, stage: "initial-positions", messages: ["a1", "a2", "a3"].map((agentId) => ({ agentId, content: "A claim." })) }]
  };

  it("leaves the scores that need the links unmeasured, and says why", async () => {
    const failures = [
      [new Error("OpenAI rejected the request (400): no."), /could not be worked out: OpenAI rejected the request \(400\): no\.$/],
      [{ text: '[{"source":"claim-1","target":', cutOff: "the reply reached its length limit" }, /: the reply reached its length limit\.$/],
      [{ text: "I cannot do that." }, /: the model's answer was not a list\.$/]
    ];
    for (const [reply, reason] of failures) {
      const notes = [];
      const graph = await buildArgumentGraph(claims, answering(reply), {}, null, notes);
      const metrics = computeMetrics(graph, run);
      assert.equal(graph.linksMeasured, false);
      assert.equal(metrics.consensusScore, null);
      assert.equal(metrics.convergenceRate, null);
      assert.equal(metrics.totalEdges, null);
      assert.equal(metrics.evidenceDensity, 1, "what the claims show is still measured");
      assert.equal(notes.length, 1);
      assert.match(notes[0], reason);
    }
  });

  it("an answer with no links is an answer: nothing failed", async () => {
    const notes = [];
    const graph = await buildArgumentGraph(claims, answering({ text: "[]" }), {}, null, notes);
    assert.equal(graph.linksMeasured, true);
    assert.equal(computeMetrics(graph, run).totalEdges, 0);
    assert.deepEqual(notes, []);
  });

  it("says how many replies the claims could not be read from", async () => {
    const good = '[{"text":"c","type":"position","confidence":"low"}]';
    let n = 0;
    const service = { generate: async () => { n += 1; return n === 2 ? { text: good.slice(0, 20), cutOff: "the reply reached its length limit" } : { text: n === 3 ? "[]" : good }; } };
    const notes = [];
    assert.equal((await extractClaims(run, service, {}, null, null, notes)).length, 1);
    assert.deepEqual(notes, ["Claims could not be read from 1 of 3 replies: the reply reached its length limit."]);
  });

  it("a long discussion is scored on all its rounds, and says how many claims were used", async () => {
    const many = [];
    for (let round = 1; round <= 7; round++) {
      for (const agent of ["a1", "a2", "a3"]) {
        for (let i = 0; i < 6; i++) many.push({ id: `${round}-${agent}-${i}`, text: "t", type: "position", confidence: "low", sourceAgentId: agent, sourceRound: round });
      }
    }
    const notes = [];
    const graph = await buildArgumentGraph(many, answering({ text: "[]" }), {}, null, notes);
    const metrics = computeMetrics(graph, run);
    assert.equal(metrics.totalClaims, 50);
    assert.deepEqual(Object.keys(metrics.claimsByRound), ["1", "2", "3", "4", "5", "6", "7"]);
    assert.ok(Object.values(metrics.claimsByRound).every((n) => n === 7 || n === 8), JSON.stringify(metrics.claimsByRound));
    assert.ok(Object.values(metrics.claimsByAgent).every((n) => n >= 14), JSON.stringify(metrics.claimsByAgent));
    assert.deepEqual(notes, ["The scores use 50 of the 126 claims found, spread over all rounds."]);
    const { evaluationDoneMessage } = await import("../client/lib/utils.js");
    assert.equal(evaluationDoneMessage({ notes }), "Discussion evaluation complete.");
    assert.match(evaluationDoneMessage({ notes: ["Claims could not be read from 1 of 3 replies: no."] }), /part of it could not be measured/);
  });

  it("both pages show 'not measured', also for runs evaluated by an earlier version", async () => {
    const { measuredScore, evaluationDoneMessage } = await import("../client/lib/utils.js");
    const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8").replace(/\r\n/g, "\n");
    const from = app.indexOf("// --- Evaluation Rendering ---");
    const compare = app.slice(app.indexOf("function renderCompareMetrics("), app.indexOf("function escapeHtml("));
    const plain = new Function("els", `${compare}\nfunction escapeHtml(v) { return String(v).replaceAll("<", "&lt;"); }
      ${app.slice(from, app.indexOf("function renderArgumentGraph("))}\nreturn { measuredScore, evaluationDoneMessage, renderMetrics, renderCompareMetrics };`);
    const els = { metricsDisplay: {} };
    const page = plain(els);

    const failed = { consensusScore: null, evidenceDensity: 0.6, claimDiversity: 0.5, convergenceRate: null, totalClaims: 30, totalEdges: null, notes: ["The links <b> failed."] };
    const earlier = { consensusScore: 0.5, evidenceDensity: 0.6, claimDiversity: 0.75, convergenceRate: 1, totalClaims: 30, totalEdges: 0 };
    const earlierEmpty = { consensusScore: 0, evidenceDensity: 0, claimDiversity: 0, convergenceRate: 0, totalClaims: 0, totalEdges: 0 };
    const fine = { consensusScore: 0, evidenceDensity: 0.6, claimDiversity: 0.5, convergenceRate: 0.25, totalClaims: 30, totalEdges: 4, notes: [] };
    const keys = ["consensusScore", "evidenceDensity", "claimDiversity", "convergenceRate"];
    for (const score of [measuredScore, page.measuredScore]) {
      const all = (metrics) => keys.map((key) => score(metrics, key));
      assert.deepEqual(all(failed), [null, 0.6, 0.5, null]);
      assert.deepEqual(all(earlier), [null, 0.6, 0.75, null]);
      assert.deepEqual(all(earlierEmpty), [null, null, null, null]);
      assert.deepEqual(all(fine), [0, 0.6, 0.5, 0.25]);
    }
    for (const message of [evaluationDoneMessage, page.evaluationDoneMessage]) {
      assert.match(message(failed), /part of it could not be measured/);
      assert.equal(message(fine), "Discussion evaluation complete.");
      assert.equal(message(undefined), "Discussion evaluation complete.");
    }

    const times = (html) => html.split("not measured").length - 1;
    page.renderMetrics(failed);
    assert.equal(times(els.metricsDisplay.innerHTML), 3);
    assert.match(els.metricsDisplay.innerHTML, /<p class="metric-note">The links &lt;b> failed\.<\/p>$/);
    page.renderMetrics(fine);
    assert.equal(times(els.metricsDisplay.innerHTML), 0);
    assert.match(els.metricsDisplay.innerHTML, />0%</);
    assert.equal(times(page.renderCompareMetrics(earlier)), 2);
    assert.doesNotMatch(page.renderCompareMetrics(earlier), /50%<|100%</);

    const shown = fs.readFileSync(path.join(__dirname, "../client/components/MetricsDisplay.svelte"), "utf8");
    for (const key of keys) assert.ok(shown.includes(`measuredScore(metrics, "${key}")`), key);
  });
});
