const { OpenAIService } = require("./openaiService");
const { AnthropicService } = require("./anthropicService");

function createLLMService(config) {
  const provider = (config.llmProvider || "openai").toLowerCase();

  if (provider === "anthropic") {
    return new AnthropicService(config.anthropic);
  }

  return new OpenAIService(config.openai);
}

function createLLMServiceForProvider(provider, config) {
  const p = (provider || "").toLowerCase();

  if (p === "anthropic") {
    return new AnthropicService(config.anthropic);
  }

  return new OpenAIService(config.openai);
}

const PROVIDERS = {
  openai: { name: "OpenAI", models: /^(?:gpt-|chatgpt-|o\d)/i, baseUrl: "OPENAI_BASE_URL" },
  anthropic: { name: "Anthropic", models: /^claude-/i, baseUrl: "ANTHROPIC_BASE_URL" }
};

/**
 * Why `provider` cannot serve `model`, or null. Only the other provider's own model
 * names are refused. Any other name may be right (a fine-tuned or custom model), and
 * with a base URL set the calls go to a service that may offer any model.
 */
function wrongProviderModel(model, provider) {
  const id = String(provider || "openai").trim().toLowerCase() === "anthropic" ? "anthropic" : "openai";
  const name = String(model || "").trim();
  if (process.env[PROVIDERS[id].baseUrl]) return null;
  const other = PROVIDERS[id === "openai" ? "anthropic" : "openai"];
  return other.models.test(name) ? `"${name}" is an ${other.name} model, and it would be sent to ${PROVIDERS[id].name}` : null;
}

module.exports = { createLLMService, createLLMServiceForProvider, wrongProviderModel };
