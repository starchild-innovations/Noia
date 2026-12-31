const OpenAI = require("openai");
const { logger } = require("../utils/logger");
const { AppError } = require("../utils/errors");
const { classifyProviderError, describeProviderFailure } = require("./providerErrors");
const { openaiCutOff } = require("../utils/cutOff");
const { RunCancelledError, throwIfCancelled, linkCancel, createIdleTimeout, sleepUnlessCancelled } = require("./cancellation");

// OpenAI rejects the reasoning setting on models that do not reason, such as
// gpt-4.1-mini ("Unsupported parameter: 'reasoning.effort' is not supported with
// this model"). Send it only to the o-series, gpt-5 and gpt-6 families, which
// include the default gpt-6-luna.
function supportsReasoningEffort(model) {
  return /^(?:o\d|gpt-5)/i.test(String(model || "").trim()) || isGpt6(model);
}

function isGpt6(model) {
  return /^gpt-6(?!\d)/i.test(String(model || "").trim());
}

function reasoningFor(model, effort) {
  const value = String(effort || "").trim();
  return value && supportsReasoningEffort(model) ? { effort: value } : undefined;
}

// gpt-6 models think before they write, and the thinking counts toward
// max_output_tokens: a 60-token cap for a title would be used up before the first
// word. They get this much on top of the cap (OpenAI's advice is to reserve at
// least 25,000 tokens), up to the most they can write in one reply. It is a
// ceiling, not a target: only the tokens used are billed.
const THINKING_ROOM = 25_000;
const GPT6_MAX_OUTPUT = 128_000;

function outputCap(model, maxOutputTokens, effort) {
  if (!isGpt6(model) || /^none$/i.test(String(effort || "").trim())) return maxOutputTokens;
  return Math.max(maxOutputTokens, Math.min(maxOutputTokens + THINKING_ROOM, GPT6_MAX_OUTPUT));
}

// gpt-6 models list "web_search" as their search tool, not the older preview.
function toolsFor(model, tools) {
  if (!tools || tools.length === 0) return {};
  if (!isGpt6(model)) return { tools };
  return { tools: tools.map((t) => (t.type === "web_search_preview" ? { ...t, type: "web_search" } : t)) };
}

// Each model takes its own list of efforts: gpt-6-luna, for one, refuses "minimal".
function refusesEffort(error) {
  if (!error || error.status !== 400) return false;
  return /^reasoning/i.test(String(error.param || "")) || /reasoning[._ ]effort/i.test(String(error.message || ""));
}

// "model effort" pairs OpenAI has refused since Noia started.
const refusedEfforts = new Set();

// A response can fail after the request was accepted (a server error half-way, a
// rate limit, a prompt it will not take). Throw its own reason, so it is retried
// and reported like any other failed call.
function assertNotFailed(response) {
  if (!response || response.status !== "failed") return;
  const detail = response.error || {};
  const reason = String(detail.message || "").trim() || "OpenAI could not finish the reply";
  if (detail.code === "invalid_prompt") {
    const err = new AppError(`OpenAI rejected the request: ${reason}`, 422, { code: detail.code });
    err.noRetry = true; // the same prompt is refused again
    throw err;
  }
  throw Object.assign(new Error(reason), { code: detail.code });
}

// The model can decline a request: its reply then holds a refusal and no text.
// Asking again gives the same answer and bills each try, so fail once with a plain
// message, as AnthropicService does.
function assertNotRefused(response, refusedInStream = false) {
  const out = response && Array.isArray(response.output) ? response.output : [];
  const refused = refusedInStream
    || out.some((item) => Array.isArray(item.content) && item.content.some((block) => block.type === "refusal"));
  if (!refused) return;
  const err = new AppError("The model declined this request. Try rewording the topic.", 422);
  err.noRetry = true;
  throw err;
}

function noTextError(cutOff, fallback) {
  return new Error(cutOff ? `${cutOff} before any text was written` : fallback);
}

class OpenAIService {
  constructor(config) {
    this.config = config;
    // maxRetries 0: the SDK's own retries (2 by default) multiplied ours, so a
    // failing call was sent up to 3x more often than "after N tries" said.
    this.client = config.apiKey ? new OpenAI({ apiKey: config.apiKey, maxRetries: 0 }) : null;
  }

  assertReady() {
    if (!this.client) {
      throw new AppError("OPENAI_API_KEY is missing. Add it to .env before running discussions.", 500);
    }
  }

  // Sends one request. If the model refuses the reasoning effort that is set, the
  // request goes again without it, so the model uses its own default, and the
  // effort is left out of that model's later calls.
  async send({ model, systemPrompt, userPrompt, maxOutputTokens, reasoningEffort, tools, stream }, options) {
    const pair = `${model} ${reasoningEffort || ""}`.toLowerCase();
    const create = (effort) => this.client.responses.create(
      {
        model,
        instructions: systemPrompt,
        input: userPrompt,
        max_output_tokens: outputCap(model, maxOutputTokens, effort),
        reasoning: reasoningFor(model, effort),
        ...(stream ? { stream: true } : {}),
        ...toolsFor(model, tools)
      },
      options
    );

    if (refusedEfforts.has(pair)) return create("");
    try {
      return await create(reasoningEffort);
    } catch (error) {
      if (!reasoningFor(model, reasoningEffort) || !refusesEffort(error)) throw error;
      if (!refusedEfforts.has(pair)) {
        refusedEfforts.add(pair);
        logger.warn(`${model} does not take the reasoning effort "${reasoningEffort}", so it runs at its own default. Change OPENAI_REASONING_EFFORT to a value it takes.`, { message: error.message });
      }
      return create("");
    }
  }

  // `signal` is the run's cancel signal: aborting it stops the request in flight.
  async generate({ systemPrompt, userPrompt, override = {}, tools, signal }) {
    this.assertReady();

    const model = override.model || this.config.model;
    const maxOutputTokens = override.maxOutputTokens || this.config.maxOutputTokens;
    const reasoningEffort = override.reasoningEffort || this.config.reasoningEffort;

    let attempt = 0;
    const maxAttempts = Math.max(1, this.config.retries + 1);

    while (attempt < maxAttempts) {
      attempt += 1;
      throwIfCancelled(signal);
      const controller = new AbortController();
      const unlink = linkCancel(signal, controller);
      const timeout = createIdleTimeout(controller, this.config.timeoutMs);

      try {
        const response = await this.send(
          { model, systemPrompt, userPrompt, maxOutputTokens, reasoningEffort, tools },
          { signal: controller.signal }
        );

        timeout.clear();
        assertNotFailed(response);

        const usage = response.usage || null;

        const sources = extractWebSources(response);
        const cutOff = openaiCutOff(response);

        if (response.output_text && response.output_text.trim()) {
          return { text: response.output_text.trim(), usage, sources, cutOff, model };
        }

        const content = extractOutputText(response);
        if (content) {
          return { text: content, usage, sources, cutOff, model };
        }

        assertNotRefused(response);
        throw noTextError(cutOff, "OpenAI response did not include output text.");
      } catch (error) {
        timeout.clear();
        if (signal && signal.aborted) throw new RunCancelledError();
        logger.warn("OpenAI call attempt failed", { attempt, message: error.message });
        if (error && error.noRetry) throw error;
        const fatal = classifyProviderError("OpenAI", error, "OPENAI_API_KEY");
        if (fatal) throw fatal; // a wrong key or empty account will not fix itself on retry

        if (attempt >= maxAttempts) {
          const reason = describeProviderFailure(error, { timedOut: timeout.timedOut, timeoutMs: this.config.timeoutMs });
          throw new AppError(`OpenAI did not answer after ${attempt} ${attempt === 1 ? "try" : "tries"}: ${reason}.`, 502, {
            message: error.message
          });
        }

        await sleepUnlessCancelled(350 * attempt, signal);
      } finally {
        unlink();
      }
    }

    throw new AppError("OpenAI generation failed unexpectedly.", 502);
  }

  // `onRestart` is called before a new try when part of a reply was already sent
  // to `onToken`, so the caller can drop it instead of showing the text twice.
  async generateStream({ systemPrompt, userPrompt, override = {}, onToken, onToolEvent, onRestart, tools, signal }) {
    this.assertReady();

    const model = override.model || this.config.model;
    const maxOutputTokens = override.maxOutputTokens || this.config.maxOutputTokens;
    const reasoningEffort = override.reasoningEffort || this.config.reasoningEffort;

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
        const stream = await this.send(
          { model, systemPrompt, userPrompt, maxOutputTokens, reasoningEffort, tools, stream: true },
          { signal: controller.signal }
        );

        let fullText = "";
        let usage = null;
        let finalResponse = null;
        let refused = false;

        for await (const event of stream) {
          timeout.touch(); // every event counts as progress
          if (event.type === "response.output_text.delta") {
            fullText += event.delta;
            sentText = true;
            if (onToken) onToken(event.delta);
          } else if (event.type === "response.refusal.delta" || event.type === "response.refusal.done") {
            refused = true;
          } else if (event.type === "response.completed" || event.type === "response.incomplete") {
            // "incomplete" is a reply cut off part-way: its usage and sources count too.
            finalResponse = { status: event.type.slice("response.".length), ...event.response };
            usage = finalResponse.usage || null;
          } else if (event.type === "response.failed") {
            assertNotFailed({ ...event.response, status: "failed" });
          } else if (event.type === "response.web_search_call.searching") {
            if (onToolEvent) onToolEvent({ type: "web_search", status: "searching" });
          } else if (event.type === "response.web_search_call.completed") {
            if (onToolEvent) onToolEvent({ type: "web_search", status: "completed" });
          }
        }

        timeout.clear();
        // A fake or proxy stream may end quietly on abort instead of throwing.
        if (signal && signal.aborted) throw new RunCancelledError();
        if (timeout.timedOut) throw new Error("The stream stopped sending data.");

        // Every finished reply ends with one of the events above. Without it the
        // connection closed early, and what arrived is only part of the reply.
        if (!finalResponse) throw new Error("the connection closed before the reply finished");

        const cutOff = openaiCutOff(finalResponse);
        if (!fullText.trim()) {
          assertNotRefused(finalResponse, refused);
          throw noTextError(cutOff, "OpenAI stream did not produce output text.");
        }

        const sources = extractWebSources(finalResponse);
        return { text: fullText.trim(), usage, sources, cutOff, model };
      } catch (error) {
        timeout.clear();
        if (signal && signal.aborted) throw new RunCancelledError();
        logger.warn("OpenAI stream attempt failed", { attempt, message: error.message });
        if (error && error.noRetry) throw error;
        const fatal = classifyProviderError("OpenAI", error, "OPENAI_API_KEY");
        if (fatal) throw fatal; // a wrong key or empty account will not fix itself on retry

        if (attempt >= maxAttempts) {
          const reason = describeProviderFailure(error, { timedOut: timeout.timedOut, timeoutMs: this.config.timeoutMs });
          throw new AppError(`OpenAI did not answer after ${attempt} ${attempt === 1 ? "try" : "tries"}: ${reason}.`, 502, {
            message: error.message
          });
        }

        if (sentText && onRestart) onRestart();
        await sleepUnlessCancelled(350 * attempt, signal);
      } finally {
        unlink();
      }
    }

    throw new AppError("OpenAI streaming failed unexpectedly.", 502);
  }
}

function extractWebSources(response) {
  const sources = [];
  const out = response && Array.isArray(response.output) ? response.output : [];
  for (const item of out) {
    const content = Array.isArray(item.content) ? item.content : [];
    for (const block of content) {
      if (block.type === "output_text" && Array.isArray(block.annotations)) {
        for (const ann of block.annotations) {
          if (ann.type === "url_citation" && ann.url) {
            sources.push({ title: ann.title || "", url: ann.url });
          }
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

function extractOutputText(response) {
  const out = response && Array.isArray(response.output) ? response.output : [];
  const parts = [];

  for (const item of out) {
    const content = Array.isArray(item.content) ? item.content : [];
    for (const block of content) {
      if (block.type === "output_text" && block.text) {
        parts.push(block.text);
      }
    }
  }

  return parts.join("\n").trim();
}

module.exports = { OpenAIService, reasoningFor, supportsReasoningEffort };
