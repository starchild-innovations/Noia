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

describe("describeProviderFailure", () => {
  const { describeProviderFailure } = require("../src/services/providerErrors");

  it("names a rate limit and keeps the provider's words", () => {
    const text = describeProviderFailure({ status: 429, error: { error: { message: "This request would exceed your organization's rate limit of 50 requests per minute." } } });
    assert.equal(text, "rate limited (429): This request would exceed your organization's rate limit of 50 requests per minute");
  });

  it("names an overloaded provider", () => {
    assert.equal(describeProviderFailure({ status: 529, error: { error: { message: "Overloaded" } } }), "the provider is overloaded (529): Overloaded");
  });

  it("names a server error", () => {
    assert.equal(describeProviderFailure({ status: 500, message: "Internal server error" }), "provider error (500): Internal server error");
  });

  it("names a dropped connection", () => {
    assert.match(describeProviderFailure({ message: "terminated" }), /^the connection dropped before the reply finished/);
    assert.match(describeProviderFailure({ code: "ECONNRESET", message: "read ECONNRESET" }), /^the connection dropped/);
  });

  it("names our own timeout", () => {
    assert.equal(describeProviderFailure({ message: "Request was aborted." }, { timedOut: true, timeoutMs: 90000 }), "no data arrived for 90 seconds (timeout)");
  });

  it("falls back to the message it was given", () => {
    assert.equal(describeProviderFailure({ message: "OpenAI stream did not produce output text." }), "OpenAI stream did not produce output text");
    assert.equal(describeProviderFailure(null), "unknown error");
  });
});
