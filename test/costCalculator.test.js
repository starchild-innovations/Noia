const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { PRICING, getModelPricing, calculateCost, calculateRunCost, splitUsageByModel, estimateRunCost, formatCost } = require("../src/services/costCalculator");

describe("Haiku 5.5 prompts over 100K tokens", () => {
  it("are charged at $0.50 / $2.50; shorter ones at $0.10 / $0.50", () => {
    const short = calculateCost("claude-haiku-5-5", { input_tokens: 1_000_000, output_tokens: 1_000_000 });
    assert.equal(short.totalCost, 0.6);
    const mixed = calculateCost("claude-haiku-5-5", {
      input_tokens: 1_200_000, output_tokens: 20_000, long_input_tokens: 200_000, long_output_tokens: 10_000
    });
    assert.equal(mixed.inputCost, 0.2);   // 1M at $0.10, 200K at $0.50
    assert.equal(mixed.outputCost, 0.03); // 10K at $0.50, 10K at $2.50
    // Other models have one price whatever the prompt length.
    assert.equal(calculateCost("claude-sonnet-5-5", { input_tokens: 200_000, output_tokens: 0, long_input_tokens: 200_000 }).totalCost, 0.4);
  });

  it("a run counts the calls with a long prompt separately", async () => {
    const { DiscussionOrchestrator } = require("../src/orchestrator/discussionOrchestrator");
    const usage = { input_tokens: 150_000, output_tokens: 100, total_tokens: 150_100 };
    const orchestrator = new DiscussionOrchestrator({
      store: { async updateAgentMemory(id, change) { change(""); } },
      openaiService: { generate: async () => ({ text: "- A line.", usage }) },
      defaultModel: "claude-haiku-5-5"
    });
    const run = { id: "run-1", topic: "t", metadata: { tokenUsage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } },
      roundMessages: [{ round: 1, messages: [{ agentId: "skeptical-reviewer", content: "x" }] }] };
    await orchestrator.updateAgentMemories(run, { "skeptical-reviewer": { memory: "" } }, {});
    assert.equal(run.metadata.tokenUsage.long_input_tokens, 150_000);
    assert.equal(run.metadata.tokenUsage.long_output_tokens, 100);
  });
});

describe("getModelPricing", () => {
  it("returns pricing for exact model match", () => {
    const pricing = getModelPricing("gpt-4.1-mini");
    assert.deepStrictEqual(pricing, { input: 0.40, output: 1.60 });
  });

  it("returns the listed model's pricing for a dated version", () => {
    const pricing = getModelPricing("gpt-4.1-mini-2025-04-14");
    assert.deepStrictEqual(pricing, { input: 0.40, output: 1.60 });
  });

  it("is case-insensitive", () => {
    const pricing = getModelPricing("GPT-4.1-MINI");
    assert.deepStrictEqual(pricing, { input: 0.40, output: 1.60 });
  });

  it("returns null for unknown model", () => {
    assert.strictEqual(getModelPricing("unknown-model-xyz"), null);
  });

  it("returns null for empty input", () => {
    assert.strictEqual(getModelPricing(""), null);
    assert.strictEqual(getModelPricing(null), null);
  });

  it("matches Anthropic models", () => {
    const pricing = getModelPricing("claude-sonnet-4-20250514");
    assert.strictEqual(pricing.input, 3.00);
    assert.strictEqual(pricing.output, 15.00);
  });
});

describe("calculateCost", () => {
  it("calculates cost for known model", () => {
    const result = calculateCost("gpt-4.1-mini", { input_tokens: 1000, output_tokens: 500 });
    assert.strictEqual(result.inputCost, 0.0004);
    assert.strictEqual(result.outputCost, 0.0008);
    assert.strictEqual(result.totalCost, 0.0012);
  });

  it("returns zero for unknown model", () => {
    const result = calculateCost("nonexistent", { input_tokens: 1000, output_tokens: 500 });
    assert.strictEqual(result.totalCost, 0);
  });

  it("returns zero for null usage", () => {
    const result = calculateCost("gpt-4.1-mini", null);
    assert.strictEqual(result.totalCost, 0);
  });

  it("handles zero tokens", () => {
    const result = calculateCost("gpt-4.1-mini", { input_tokens: 0, output_tokens: 0 });
    assert.strictEqual(result.totalCost, 0);
  });

  it("handles large token counts", () => {
    const result = calculateCost("claude-3-opus-20240229", { input_tokens: 1_000_000, output_tokens: 500_000 });
    assert.strictEqual(result.inputCost, 15);
    assert.strictEqual(result.outputCost, 37.5);
    assert.strictEqual(result.totalCost, 52.5);
  });
});

describe("estimateRunCost", () => {
  it("returns positive estimate for valid inputs", () => {
    const result = estimateRunCost("gpt-4.1-mini", 500, 3, 3);
    assert.ok(result.estimatedCost > 0);
    assert.ok(result.breakdown);
    assert.ok(result.breakdown.estimatedInputTokens > 0);
    assert.ok(result.breakdown.estimatedOutputTokens > 0);
  });

  it("returns zero for unknown model", () => {
    const result = estimateRunCost("nonexistent", 500, 3, 3);
    assert.strictEqual(result.estimatedCost, 0);
    assert.strictEqual(result.breakdown, null);
  });

  it("scales with rounds", () => {
    const r2 = estimateRunCost("gpt-4.1-mini", 500, 2, 3);
    const r4 = estimateRunCost("gpt-4.1-mini", 500, 4, 3);
    assert.ok(r4.estimatedCost > r2.estimatedCost);
  });

  it("scales with agent count", () => {
    const a2 = estimateRunCost("gpt-4.1-mini", 500, 3, 2);
    const a4 = estimateRunCost("gpt-4.1-mini", 500, 3, 4);
    assert.ok(a4.estimatedCost > a2.estimatedCost);
  });
});

describe("formatCost", () => {
  it("formats zero", () => {
    assert.strictEqual(formatCost(0), "$0.00");
  });

  it("formats small costs with 4 decimals", () => {
    assert.strictEqual(formatCost(0.0012), "~$0.0012");
  });

  it("formats larger costs with 2 decimals", () => {
    assert.strictEqual(formatCost(1.50), "~$1.50");
  });
});

describe("estimateRunCost covers the calls after the debate", () => {
  it("includes title, memory, claim and graph calls", () => {
    const r = estimateRunCost("gpt-4.1-mini", 400, 2, 3);
    // Of 2 rounds the agents debate in one: 3 agents x 800 + 2000 for the report = 4400 output tokens.
    assert.ok(r.breakdown.estimatedOutputTokens > 4400 + 2000, `got ${r.breakdown.estimatedOutputTokens}`);
  });

  // The estimate's assumptions about reply lengths, fed to a real run: what the
  // orchestrator then sends must be close to what the estimate said it would.
  for (const rounds of [2, 4, 5, 8]) {
    it(`is close to what a run of ${rounds} rounds sends`, async () => {
      const { DiscussionOrchestrator } = require("../src/orchestrator/discussionOrchestrator");
      const config = { identity: "i".repeat(240), system: "s".repeat(760), memory: "m".repeat(150), config: {} };
      const tokens = (kind) => ({ title: 15, memory: 150, summary: 500, claims: 300, graph: 200, final: 2000, agent: 800 })[kind];
      const kindOf = (s, u) => s.includes("descriptive titles") ? "title" : s.includes("memory manager") ? "memory"
        : s.includes("summarize scientific") ? "summary" : s.includes("extract claims") ? "claims"
          : s.includes("identify relationships") ? "graph" : u.includes("Create a final synthesis") ? "final" : "agent";
      const llm = {
        async generate({ systemPrompt, userPrompt }) {
          const kind = kindOf(systemPrompt, userPrompt);
          const text = kind === "claims"
            ? JSON.stringify([1, 2, 3, 4].map(() => ({ text: "c".repeat(200), type: "position", confidence: "high" })))
            : kind === "graph" ? "[]" : "w".repeat(tokens(kind) * 4);
          const input = Math.ceil((systemPrompt.length + userPrompt.length) / 4);
          return { text, usage: { input_tokens: input, output_tokens: tokens(kind), total_tokens: input + tokens(kind) } };
        }
      };
      const store = {
        async createRunRecord(r) { return { id: "r", roundMessages: [], ...r }; },
        async saveRun() {}, async saveExport() {}, async appendAgentSessionEntry() {},
        async loadAgent(agentId) { return { agentId, ...config }; },
        async updateAgentMemory() { return true; }
      };
      const topic = "t".repeat(400);
      const run = await new DiscussionOrchestrator({ store, openaiService: llm, defaultModel: "gpt-4.1" })
        .runDiscussion({ topic, title: "", rounds, settings: {} });
      const sent = run.metadata.tokenUsage.input_tokens;
      const guess = estimateRunCost("gpt-4.1", topic.length, rounds, 3).breakdown.estimatedInputTokens;
      assert.ok(Math.abs(guess - sent) < sent * 0.15, `estimated ${guess}, sent ${sent}`);
    });
  }
});


describe("Mythos models are priced like the matching Fable", () => {
  const pairs = [["claude-mythos-5-2", "claude-fable-5-2"], ["claude-mythos-5-1", "claude-fable-5-1"], ["claude-mythos-5", "claude-fable-5"]];

  it("in the server's price table", () => {
    for (const [mythos, fable] of pairs) {
      assert.deepEqual(getModelPricing(mythos), getModelPricing(fable));
    }
    assert.deepEqual(getModelPricing("claude-mythos-5-2"), { input: 8.00, output: 40.00 });
    const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000 };
    assert.equal(calculateCost("claude-mythos-5-2", usage).totalCost, 48);
  });

  it("the page's table and the fallback page's table list the same Claude and OpenAI prices as the server's", async () => {
    const { PRICING: serverTable } = require("../src/services/costCalculator");
    const { PRICING: pageTable } = await import("../client/lib/costs.js");
    const chat = Object.fromEntries(Object.entries(serverTable).filter(([id]) => !id.startsWith("text-embedding")));
    assert.deepEqual(pageTable, chat);

    const fallback = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "public", "app.js"), "utf8");
    for (const [id, price] of Object.entries(chat)) {
      const line = new RegExp(`"${id.replace(/[.]/g, "\\.")}": \\{ input: ([0-9.]+), output: ([0-9.]+) \\}`).exec(fallback);
      assert.ok(line, `public/app.js has no price for ${id}`);
      assert.equal(Number(line[1]), price.input, id);
      assert.equal(Number(line[2]), price.output, id);
    }
  });
});

describe("the page's cost for long prompts", () => {
  it("matches the server's cost when a Haiku 5.5 prompt is over 100K tokens", async () => {
    const { calculateCost } = require("../src/services/costCalculator");
    const { clientCalculateCost, addUsage, usageTotals, LONG_PROMPT_PRICING } = await import("../client/lib/costs.js");
    const calls = [
      { input_tokens: 150_000, output_tokens: 2_000, total_tokens: 152_000 },
      { input_tokens: 20_000, output_tokens: 1_000, total_tokens: 21_000 }
    ];
    let live = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
    for (const u of calls) live = addUsage(live, u);
    assert.equal(live.long_input_tokens, 150_000);
    assert.equal(live.long_output_tokens, 2_000);
    const server = calculateCost("claude-haiku-5-5", live).totalCost;
    // 150K x $0.50 + 2K x $2.50 + 20K x $0.10 + 1K x $0.50, per million.
    assert.equal(server, 0.0825);
    assert.ok(Math.abs(clientCalculateCost("claude-haiku-5-5", live) - server) < 1e-9);
    assert.ok(Math.abs(clientCalculateCost("claude-haiku-5-5", usageTotals(live)) - server) < 1e-9);
    // Short prompts and other models are unchanged.
    assert.ok(Math.abs(clientCalculateCost("claude-haiku-5-5", calls[1]) - 0.0025) < 1e-9);
    assert.ok(Math.abs(clientCalculateCost("claude-sonnet-5-5", live) - calculateCost("claude-sonnet-5-5", live).totalCost) < 1e-9);

    const { LONG_PROMPT_PRICING: serverLong, LONG_PROMPT_TOKENS: serverTokens } = require("../src/services/costCalculator");
    const { LONG_PROMPT_TOKENS } = await import("../client/lib/costs.js");
    assert.deepEqual(LONG_PROMPT_PRICING, serverLong);
    assert.equal(LONG_PROMPT_TOKENS, serverTokens);
    const fallback = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "public", "app.js"), "utf8");
    assert.match(fallback, /"claude-haiku-5-5": \{ input: 0\.50, output: 2\.50 \}/);
  });
});

describe("a run where an agent used its own model", () => {
  const usage = { input_tokens: 3_000_000, output_tokens: 3_000_000, total_tokens: 6_000_000 };
  const modelUsage = { "gpt-5.4": { input_tokens: 1_000_000, output_tokens: 1_000_000, total_tokens: 2_000_000 } };

  it("costs that agent's calls at its own model's price, and the rest at the run's", () => {
    // 2M in / 2M out at gpt-4.1-mini (0.40 / 1.60) plus 1M / 1M at gpt-5.4 (2.50 / 15.00).
    const cost = calculateRunCost("gpt-4.1-mini", usage, modelUsage);
    assert.equal(cost.totalCost, 0.8 + 3.2 + 2.5 + 15);
    assert.deepEqual(splitUsageByModel("gpt-4.1-mini", usage, modelUsage).map(([m, u]) => [m, u.total_tokens]),
      [["gpt-4.1-mini", 4_000_000], ["gpt-5.4", 2_000_000]]);
  });

  it("a run saved before per-model usage existed costs as before", () => {
    assert.deepEqual(calculateRunCost("gpt-4.1-mini", usage, undefined), calculateCost("gpt-4.1-mini", usage));
    assert.deepEqual(calculateRunCost("gpt-4.1-mini", usage, {}), calculateCost("gpt-4.1-mini", usage));
  });

  it("the Markdown and HTML exports show that cost", () => {
    const { buildMarkdownExport, buildHtmlExport } = require("../src/services/exportBuilder");
    const run = { id: "r1", topic: "t", title: "T", roundMessages: [], finalReport: "", metadata: { model: "gpt-4.1-mini", tokenUsage: usage, modelUsage } };
    assert.match(buildMarkdownExport(run), /\*\*Cost:\*\* ~\$21\.50/);
    assert.match(buildHtmlExport(run), /<strong>Cost:<\/strong> ~\$21\.50/);
  });

  it("the page works it out the same way (client and fallback page)", async () => {
    const { clientRunCost } = await import("../client/lib/costs.js");
    assert.ok(Math.abs(clientRunCost("gpt-4.1-mini", usage, modelUsage) - 21.5) < 1e-9);
    assert.ok(Math.abs(clientRunCost("gpt-4.1-mini", usage, undefined) - 6) < 1e-9);
    const app = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "public", "app.js"), "utf8");
    assert.match(app, /displayTokens\(usage, run\.metadata\.model, run\.metadata\.modelUsage\)/);
    assert.match(app, /runCostLabel\(clientRunCost\(costModel, usage, costModelUsage\), clientUnpricedModels\(costModel, usage, costModelUsage\)\)/);
  });
});

describe("compareCostLabel (the cost line in the comparison view)", () => {
  it("never throws, whatever the server sent", async () => {
    const { compareCostLabel, formatCost } = await import("../client/lib/costs.js");
    // A run that failed before any model call: this used to throw "toFixed is not a function".
    assert.equal(compareCostLabel({ inputCost: 0, outputCost: 0, totalCost: 0 }, { input_tokens: 0, output_tokens: 0, total_tokens: 0 }), "$0.00");
    assert.equal(compareCostLabel({ inputCost: 0, outputCost: 0, totalCost: 0 }), "$0.00");
    // Tokens were used but the model has no price on record.
    assert.equal(compareCostLabel({ totalCost: 0 }, { total_tokens: 1800 }), "N/A");
    assert.equal(compareCostLabel({ totalCost: 0.0084 }), "~$0.0084");
    assert.equal(compareCostLabel({ totalCost: 1.5 }), "~$1.50");
    assert.equal(compareCostLabel(null), "N/A");
    assert.equal(compareCostLabel(undefined), "N/A");
    assert.equal(compareCostLabel({}), "N/A");
    assert.equal(formatCost({ totalCost: 0 }), "");
    assert.equal(formatCost(0), "");
  });
});

describe("a run where some calls were on a model with no price on record", () => {
  const { unpricedModels, formatRunCost } = require("../src/services/costCalculator");
  // The reviewer's case: the skeptic set to gpt-5, the rest of the run on gpt-4.1-mini.
  const usage = { input_tokens: 300_000, output_tokens: 60_000, total_tokens: 360_000 };
  const modelUsage = { "gpt-5": { input_tokens: 100_000, output_tokens: 20_000, total_tokens: 120_000 } };

  it("says which models were left out of the cost, instead of counting them at $0 silently", () => {
    const cost = calculateRunCost("gpt-4.1-mini", usage, modelUsage);
    // 200K in / 40K out at gpt-4.1-mini (0.40 / 1.60); the gpt-5 tokens have no price.
    assert.equal(cost.totalCost, 0.144);
    assert.deepEqual(cost.unpricedModels, ["gpt-5"]);
    assert.deepEqual(unpricedModels("gpt-4.1-mini", usage, modelUsage), ["gpt-5"]);
    assert.equal(formatRunCost(cost), "~$0.14 + gpt-5 tokens not priced");
  });

  it("a whole run on an unpriced model is 'not available', not $0", () => {
    const cost = calculateRunCost("gpt-5", usage, undefined);
    assert.equal(cost.totalCost, 0);
    assert.deepEqual(cost.unpricedModels, ["gpt-5"]);
    assert.equal(formatRunCost(cost), "not available (gpt-5 tokens not priced)");
  });

  it("a priced run is unchanged: no unpricedModels field, the same cost line", () => {
    const cost = calculateRunCost("gpt-4.1-mini", usage, { "gpt-5.4": modelUsage["gpt-5"] });
    assert.equal(cost.unpricedModels, undefined);
    assert.equal(formatRunCost(cost), formatCost(cost.totalCost));
    assert.equal(formatRunCost({ totalCost: 0 }), "");
    // An unpriced model with no tokens is not named.
    assert.equal(calculateRunCost("gpt-4.1-mini", usage, { "gpt-5": { input_tokens: 0, output_tokens: 0 } }).unpricedModels, undefined);
  });

  it("the Markdown and HTML exports say the cost is partial, with the model name escaped", () => {
    const { buildMarkdownExport, buildHtmlExport } = require("../src/services/exportBuilder");
    const run = { id: "r2", topic: "t", title: "T", roundMessages: [], finalReport: "", metadata: { model: "gpt-4.1-mini", tokenUsage: usage, modelUsage } };
    assert.match(buildMarkdownExport(run), /\*\*Cost:\*\* ~\$0\.14 \+ gpt-5 tokens not priced/);
    assert.match(buildHtmlExport(run), /<strong>Cost:<\/strong> ~\$0\.14 \+ gpt-5 tokens not priced/);
    const odd = { ...run, metadata: { ...run.metadata, modelUsage: { "<b>x</b>": modelUsage["gpt-5"] } } };
    assert.match(buildHtmlExport(odd), /&lt;b&gt;x&lt;\/b&gt; tokens not priced/);
  });

  it("the page says the same (client and fallback page)", async () => {
    const { clientRunCost, clientUnpricedModels, runCostLabel, compareCostLabel } = await import("../client/lib/costs.js");
    const cost = clientRunCost("gpt-4.1-mini", usage, modelUsage);
    assert.ok(Math.abs(cost - 0.144) < 1e-9);
    assert.deepEqual(clientUnpricedModels("gpt-4.1-mini", usage, modelUsage), ["gpt-5"]);
    assert.equal(runCostLabel(cost, ["gpt-5"]), "~$0.14 + gpt-5 tokens not priced");
    assert.equal(runCostLabel(0, ["gpt-5"]), "not available (gpt-5 tokens not priced)");
    assert.equal(runCostLabel(cost, []), "~$0.14");
    // Before the first reply the run's model is not known yet: nothing is called unpriced.
    assert.deepEqual(clientUnpricedModels("", usage, {}), []);
    assert.equal(compareCostLabel({ totalCost: 0.144, unpricedModels: ["gpt-5"] }), "~$0.14 + gpt-5 tokens not priced");

    // The fallback page has the same two functions, word for word apart from "export".
    const fs = require("node:fs");
    const path = require("node:path");
    const norm = (s) => s.replace(/\r\n/g, "\n");
    const lib = norm(fs.readFileSync(path.join(__dirname, "..", "client", "lib", "costs.js"), "utf8"));
    const app = norm(fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8"));
    const body = (src, name) => {
      const at = src.search(new RegExp(`^(?:export )?function ${name}\\(`, "m"));
      assert.ok(at >= 0, name);
      return src.slice(at, src.indexOf("\n}\n", at) + 2).replace(/^export /, "").replace(/^\s*\/\/.*\n/gm, "");
    };
    for (const name of ["pricingIdFor", "clientUnpricedModels", "runCostLabel"]) {
      assert.equal(body(app, name), body(lib, name), name);
    }
  });
});

describe("The default OpenAI model", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { retiredModelWarning } = require("../src/services/retiredModels");
  const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

  it("is the same in the code, .env.example and README, has a price and no shutdown date", () => {
    const inExample = read(".env.example").match(/^OPENAI_MODEL=(\S+)/m)[1];
    const inCode = read("src/config/index.js").match(/OPENAI_MODEL \|\| "([^"]+)"/)[1];
    const inReadme = read("README.md").match(/\| `OPENAI_MODEL` \| `([^`]+)`/)[1];
    assert.deepEqual([inExample, inCode, inReadme], ["gpt-6-luna", "gpt-6-luna", "gpt-6-luna"]);
    assert.deepEqual(getModelPricing(inCode), { input: 0.10, output: 0.50 });
    assert.equal(retiredModelWarning(inCode), null);
  });

  it("a model OpenAI shuts down gets one plain line at startup", () => {
    const before = new Date("2026-12-26T12:00:00Z");
    assert.equal(retiredModelWarning("gpt-4.1-mini", before),
      "OpenAI shuts down gpt-4.1-mini on 14 January 2027; discussions will fail from then on. Set OPENAI_MODEL=gpt-6-luna (Noia's default) in .env and restart.");
    assert.match(retiredModelWarning("gpt-4.1-mini-2025-04-14", new Date("2027-01-14T00:00:00Z")), /^OpenAI shut down gpt-4\.1-mini-2025-04-14 on 14 January 2027, so discussions will fail\./);
    assert.match(retiredModelWarning(" GPT-5-mini ", before), /^OpenAI shut down gpt-5-mini on 11 December 2026/);
    // The May 2024 version of gpt-4o went before the rest.
    assert.match(retiredModelWarning("gpt-4o-2024-05-13", before), /shut down .* on 23 October 2026/);
    for (const other of ["gpt-5.4", "o3-pro", "gpt-4o-audio-preview", "my-local-model", "", undefined]) assert.equal(retiredModelWarning(other, before), null);
    assert.match(read("server.js"), /provider === "anthropic" \? null : retiredModelWarning\(config\.openai\.model\)/);
  });
});

describe("A model whose name only starts like a listed one", () => {
  const others = ["o3-pro", "o3-deep-research", "gpt-5.4-pro", "gpt-4o-audio-preview", "claude-opus-5-9"];
  const dated = [["o3-2025-04-16", "o3"], ["gpt-4.1-mini-2025-04-14", "gpt-4.1-mini"], ["claude-haiku-4-5-20251001", "claude-haiku-4-5"]];
  const usage = { input_tokens: 1000000, output_tokens: 0, total_tokens: 1000000 };

  it("has no price on the server; a dated version has the listed price", () => {
    for (const model of others) assert.deepEqual(calculateRunCost(model, usage).unpricedModels, [model]);
    for (const [model, listed] of dated) assert.equal(getModelPricing(model), PRICING[listed], model);
  });

  it("the same on both pages", async () => {
    const page = await import("../client/lib/costs.js");
    const app = require("node:fs").readFileSync(require("node:path").join(__dirname, "../public/app.js"), "utf8").replace(/\r\n/g, "\n");
    const from = app.indexOf("const PRICING = {");
    const plain = new Function(`${app.slice(from, app.indexOf("function formatCost(", from))}\nreturn clientCalculateCost;`)();
    for (const cost of [page.clientCalculateCost, plain]) {
      for (const model of others) assert.equal(cost(model, usage), 0, model);
      for (const [model, listed] of dated) assert.equal(cost(model, usage), PRICING[listed].input, model);
    }
    assert.deepEqual(page.clientUnpricedModels("o3-pro", usage), ["o3-pro"]);
  });
});

describe("Claude Opus 5.6 and Sonnet 5.6", () => {
  it("have their price on the server and on both pages", async () => {
    const page = await import("../client/lib/costs.js");
    const app = require("node:fs").readFileSync(require("node:path").join(__dirname, "../public/app.js"), "utf8");
    for (const [model, input, output] of [["claude-opus-5-6", 4, 20], ["claude-sonnet-5-6", 2, 10]]) {
      assert.deepEqual(getModelPricing(model), { input, output });
      assert.deepEqual(page.PRICING[model], { input, output });
      assert.ok(app.includes(`"${model}": { input: ${input}.00, output: ${output}.00 }`), model);
    }
  });
});
