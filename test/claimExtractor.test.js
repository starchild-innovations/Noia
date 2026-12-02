const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

describe("extractClaims reports each call's usage", () => {
  it("passes usage to onUsage", async () => {
    const { extractClaims } = require("../src/services/claimExtractor");
    const run = { roundMessages: [{ round: 1, stage: "debate", messages: [{ agentId: "a", content: "x" }, { agentId: "b", content: "y" }] }] };
    const llm = { generate: async () => ({ text: "[]", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }) };
    const seen = [];
    await extractClaims(run, llm, {}, (u) => seen.push(u));
    assert.strictEqual(seen.length, 2);
    assert.strictEqual(seen[0].total_tokens, 15);
  });
});

