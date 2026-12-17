const Anthropic = require("@anthropic-ai/sdk");
const { logger } = require("../utils/logger");
const { AppError } = require("../utils/errors");
const { classifyProviderError, describeProviderFailure } = require("./providerErrors");
const { anthropicCutOff } = require("../utils/cutOff");
const { RunCancelledError, throwIfCancelled, linkCancel, createIdleTimeout, sleepUnlessCancelled } = require("./cancellation");

// Current Claude models can decline a request (stop_reason "refusal"). Retrying
// gives the same answer and bills each attempt, so fail once with a plain message.
function assertNotRefused(response) {
  if (response && response.stop_reason === "refusal") {
    const err = new AppError("The model declined this request. Try rewording the topic.", 422, {
      stop_details: response.stop_details || null
    });
    err.noRetry = true;
    throw err;
  }
}

class AnthropicService {
  constructor(config) {
    this.config = config;
    // Without a timeout of its own, the SDK refuses a non-streamed request whose
    // max_tokens could take over 10 minutes ("Streaming is required..."), so a large
    // ANTHROPIC_MAX_OUTPUT_TOKENS broke titles, memory updates and reports. The app's
    // own timeout (timeoutMs) still decides; this one is only at least as long.
    // maxRetries 0: the SDK's own retries (2 by default) multiplied ours, so a
    // failing call was sent up to 3x more often than "after N tries" said.
    this.client = config.apiKey
      ? new Anthropic({ apiKey: config.apiKey, timeout: Math.max(600000, Number(config.timeoutMs) || 0), maxRetries: 0 })
      : null;
  }

  assertReady() {
    if (!this.client) {
      throw new AppError("ANTHROPIC_API_KEY is missing. Add it to .env before running discussions.", 500);
    }
  }

  // `signal` is the run's cancel signal: aborting it stops the request in flight.
  async generate({ systemPrompt, userPrompt, override = {}, tools, signal }) {
    this.assertReady();

    const model = override.model || this.config.model;
    // Current Claude models think before answering, and thinking counts toward
    // max_tokens, so small per-call limits (titles, memory updates) could leave no
    // room for text. Use at least the configured limit; it is a ceiling, not a cost.
    const maxTokens = Math.max(override.maxOutputTokens || 0, this.config.maxOutputTokens);

    let attempt = 0;
    const maxAttempts = Math.max(1, this.config.retries + 1);

    while (attempt < maxAttempts) {
      attempt += 1;
      throwIfCancelled(signal);
      const controller = new AbortController();
      const unlink = linkCancel(signal, controller);
      const timeout = createIdleTimeout(controller, this.config.timeoutMs);

      try {
        const response = await this.client.messages.create(
          {
            model,
            max_tokens: maxTokens,
            system: systemPrompt,
            messages: [{ role: "user", content: userPrompt }],
            ...(tools && tools.length > 0 ? { tools } : {})
          },
          { signal: controller.signal }
        );

        timeout.clear();
        assertNotRefused(response);
        const cutOff = anthropicCutOff(response);
        if (cutOff) logger.warn("Anthropic reply was cut off", { model, maxTokens, reason: response.stop_reason });

        const text = (response.content || [])
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n")
          .trim();

        const usage = response.usage
          ? {
              input_tokens: response.usage.input_tokens || 0,
              output_tokens: response.usage.output_tokens || 0,
              total_tokens: (response.usage.input_tokens || 0) + (response.usage.output_tokens || 0)
            }
          : null;

        if (!text) {
          throw new Error(cutOff ? `${cutOff} before any text was written` : "Anthropic response did not include output text.");
        }

        const sources = extractWebSources(response);
        return { text, usage, sources, cutOff, model };
      } catch (error) {
        timeout.clear();
        if (signal && signal.aborted) throw new RunCancelledError();
        logger.warn("Anthropic call attempt failed", { attempt, message: error.message });
        if (error && error.noRetry) throw error; // a declined request fails the same way again
        const fatal = classifyProviderError("Anthropic", error, "ANTHROPIC_API_KEY");
        if (fatal) throw fatal; // a wrong key or empty account will not fix itself on retry

        if (attempt >= maxAttempts) {
          const reason = describeProviderFailure(error, { timedOut: timeout.timedOut, timeoutMs: this.config.timeoutMs });
          throw new AppError(`Anthropic did not answer after ${attempt} ${attempt === 1 ? "try" : "tries"}: ${reason}.`, 502, {
            message: error.message
          });
        }

        await sleepUnlessCancelled(350 * attempt, signal);
      } finally {
        unlink();
      }
    }

    throw new AppError("Anthropic generation failed unexpectedly.", 502);
  }

  // `onRestart` is called before a new try when part of a reply was already sent
  // to `onToken`, so the caller can drop it instead of showing the text twice.
  async generateStream({ systemPrompt, userPrompt, override = {}, onToken, onToolEvent, onRestart, tools, signal }) {
    this.assertReady();

    const model = override.model || this.config.model;
    // Current Claude models think before answering, and thinking counts toward
    // max_tokens, so small per-call limits (titles, memory updates) could leave no
    // room for text. Use at least the configured limit; it is a ceiling, not a cost.
    const maxTokens = Math.max(override.maxOutputTokens || 0, this.config.maxOutputTokens);

    let attempt = 0;
    const maxAttempts = Math.max(1, this.config.retries + 1);

    while (attempt < maxAttempts) {
      attempt += 1;
      throwIfCancelled(signal);
      const controller = new AbortController();
      const unlink = linkCancel(signal, controller);
      // For a stream the timeout is the longest wait with nothing arriving, not a
      // limit on the whole reply: a long answer that keeps streaming is not cut
      // off and paid for again.
      const timeout = createIdleTimeout(controller, this.config.timeoutMs);
      let sentText = false;

      try {
        const stream = this.client.messages.stream(
          {
            model,
            max_tokens: maxTokens,
            system: systemPrompt,
            messages: [{ role: "user", content: userPrompt }],
            ...(tools && tools.length > 0 ? { tools } : {})
          },
          { signal: controller.signal }
        );

        // Every event counts as progress, including thinking and tool use.
        stream.on("streamEvent", () => timeout.touch());

        stream.on("text", (text) => {
          timeout.touch();
          sentText = true;
          if (onToken) onToken(text);
        });

        stream.on("contentBlock", (block) => {
          if (block.type === "web_search_tool_result" || block.type === "server_tool_use") {
            if (onToolEvent) onToolEvent({ type: "web_search", status: "completed" });
          }
        });

        const message = await stream.finalMessage();
        timeout.clear();
        assertNotRefused(message);
        const cutOff = anthropicCutOff(message);
        if (cutOff) logger.warn("Anthropic reply was cut off", { model, maxTokens, reason: message.stop_reason });

        const text = (message.content || [])
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n")
          .trim();

        const usage = message.usage
          ? {
              input_tokens: message.usage.input_tokens || 0,
              output_tokens: message.usage.output_tokens || 0,
              total_tokens: (message.usage.input_tokens || 0) + (message.usage.output_tokens || 0)
            }
          : null;

        if (!text) {
          throw new Error(cutOff ? `${cutOff} before any text was written` : "Anthropic stream did not produce output text.");
        }

        const sources = extractWebSources(message);
        return { text, usage, sources, cutOff, model };
      } catch (error) {
        timeout.clear();
        if (signal && signal.aborted) throw new RunCancelledError();
        logger.warn("Anthropic stream attempt failed", { attempt, message: error.message });
        if (error && error.noRetry) throw error; // a declined request fails the same way again
        const fatal = classifyProviderError("Anthropic", error, "ANTHROPIC_API_KEY");
        if (fatal) throw fatal; // a wrong key or empty account will not fix itself on retry

        if (attempt >= maxAttempts) {
          const reason = describeProviderFailure(error, { timedOut: timeout.timedOut, timeoutMs: this.config.timeoutMs });
          throw new AppError(`Anthropic did not answer after ${attempt} ${attempt === 1 ? "try" : "tries"}: ${reason}.`, 502, {
            message: error.message
          });
        }

        if (sentText && onRestart) onRestart();
        await sleepUnlessCancelled(350 * attempt, signal);
      } finally {
        unlink();
      }
    }

    throw new AppError("Anthropic streaming failed unexpectedly.", 502);
  }
}

function extractWebSources(message) {
  const sources = [];
  const content = Array.isArray(message.content) ? message.content : [];
  for (const block of content) {
    if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
      for (const result of block.content) {
        if (result.type === "web_search_result" && result.url) {
          sources.push({ title: result.title || "", url: result.url });
        }
      }
    }
  }
  const seen = new Set();
  return sources.filter((s) => {
    if (seen.has(s.url)) return false;
    seen.add(s.url);
    return true;
  });
}

module.exports = { AnthropicService };
