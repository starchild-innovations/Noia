const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { OpenAIService, reasoningFor } = require("../src/services/openaiService");

function serviceWith(config, seen) {
  const service = new OpenAIService({
    apiKey: "sk-test",
    model: "gpt-4.1-mini",
    maxOutputTokens: 100,
    temperature: 0.2,
    reasoningEffort: "medium",
    retries: 0,
    timeoutMs: 5000,
    ...config
  });
  // Stand-in client: records the request and answers like the Responses API.
  service.client = {
    responses: {
      create: async (body) => {
        seen.push(body);
        if (body.stream) {
          return (async function* () {
            yield { type: "response.output_text.delta", delta: "ok" };
            yield { type: "response.completed", response: { output_text: "ok", usage: null, output: [] } };
          })();
        }
        return { output_text: "ok", usage: null, output: [] };
      }
    }
  };
  return service;
}

describe("OpenAI reasoning setting", () => {
  it("is left out for models that do not reason, such as the default gpt-4.1-mini", () => {
    assert.equal(reasoningFor("gpt-4.1-mini", "medium"), undefined);
    assert.equal(reasoningFor("gpt-4o", "high"), undefined);
  });

  it("is sent to the o-series and gpt-5 families", () => {
    assert.deepEqual(reasoningFor("gpt-5.4", "medium"), { effort: "medium" });
    assert.deepEqual(reasoningFor("o4-mini", "low"), { effort: "low" });
  });

  it("an empty setting turns it off for every model", () => {
    assert.equal(reasoningFor("gpt-5.4", ""), undefined);
    assert.equal(reasoningFor("gpt-5.4", undefined), undefined);
  });

  it("generate and generateStream build the request the same way", async () => {
    const seen = [];
    const plain = serviceWith({}, seen);
    await plain.generate({ systemPrompt: "s", userPrompt: "u" });
    await plain.generateStream({ systemPrompt: "s", userPrompt: "u" });
    assert.equal(seen.length, 2);
    for (const body of seen) assert.equal(body.reasoning, undefined);

    const seenReasoning = [];
    const reasoning = serviceWith({ model: "gpt-5.4" }, seenReasoning);
    await reasoning.generate({ systemPrompt: "s", userPrompt: "u" });
    await reasoning.generateStream({ systemPrompt: "s", userPrompt: "u" });
    for (const body of seenReasoning) assert.deepEqual(body.reasoning, { effort: "medium" });

    // A per-discussion model override decides, not the configured default.
    const seenOverride = [];
    const override = serviceWith({ model: "gpt-5.4" }, seenOverride);
    await override.generate({ systemPrompt: "s", userPrompt: "u", override: { model: "gpt-4.1-mini" } });
    assert.equal(seenOverride[0].reasoning, undefined);
  });
});
