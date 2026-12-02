const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { classifyProviderError } = require("../src/services/providerErrors");

describe("classifyProviderError", () => {
  it("a rejected key stops at once and names the setting", () => {
    const err = classifyProviderError("Anthropic", { status: 401, message: "invalid x-api-key" }, "ANTHROPIC_API_KEY");
    assert.equal(err.noRetry, true);
    assert.equal(err.statusCode, 401);
    assert.match(err.message, /ANTHROPIC_API_KEY/);
  });

  it("an empty account is reported as such (Anthropic 400, OpenAI 429 quota)", () => {
    const a = classifyProviderError("Anthropic", { status: 400, error: { error: { message: "Your credit balance is too low" } } }, "K");
    const o = classifyProviderError("OpenAI", { status: 429, code: "insufficient_quota", message: "You exceeded your current quota" }, "K");
    for (const e of [a, o]) {
      assert.equal(e.noRetry, true);
      assert.equal(e.statusCode, 402);
      assert.match(e.message, /credits or quota/);
    }
  });

  it("rate limits, outages and timeouts are left to retry", () => {
    assert.equal(classifyProviderError("OpenAI", { status: 429, message: "Rate limit reached" }, "K"), null);
    assert.equal(classifyProviderError("OpenAI", { status: 503, message: "overloaded" }, "K"), null);
    assert.equal(classifyProviderError("OpenAI", { code: "ETIMEDOUT", message: "timeout" }, "K"), null);
  });
});
