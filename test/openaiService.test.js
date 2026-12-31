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
  it("is left out for models that do not reason, such as gpt-4.1-mini", () => {
    assert.equal(reasoningFor("gpt-4.1-mini", "medium"), undefined);
    assert.equal(reasoningFor("gpt-4o", "high"), undefined);
  });

  it("is sent to the o-series, gpt-5 and gpt-6 families", () => {
    assert.deepEqual(reasoningFor("gpt-6-luna", "medium"), { effort: "medium" });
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

describe("gpt-6 models", () => {
  const ask = { systemPrompt: "s", userPrompt: "u" };
  const both = async (service, args) => { await service.generate(args); await service.generateStream(args); };

  it("get room to think on top of every cap, unless thinking is off", async () => {
    const caps = async (config, override) => {
      const seen = [];
      await both(serviceWith({ model: "gpt-6-luna", maxOutputTokens: 1200, ...config }, seen), { ...ask, override });
      for (const body of seen) assert.equal("temperature" in body, false);
      return [...new Set(seen.map((b) => b.max_output_tokens))];
    };
    assert.deepEqual(await caps({}, { maxOutputTokens: 60 }), [25_060]);
    assert.deepEqual(await caps({}), [26_200]);
    assert.deepEqual(await caps({ reasoningEffort: "" }), [26_200]); // it thinks by default
    assert.deepEqual(await caps({ reasoningEffort: "none" }, { maxOutputTokens: 60 }), [60]);
    assert.deepEqual(await caps({ maxOutputTokens: 120_000 }), [128_000]); // the most it can write
    // Other models are asked for exactly what they were before.
    assert.deepEqual(await caps({ model: "gpt-5.4" }), [1200]);
    assert.deepEqual(await caps({ model: "gpt-4.1-mini" }), [1200]);
  });

  it("are given the web search tool they list; other models keep the one they had", async () => {
    const tools = [{ type: "web_search_preview" }];
    const seen = [];
    await both(serviceWith({ model: "gpt-6-luna" }, seen), { ...ask, tools });
    await both(serviceWith({ model: "gpt-5.4" }, seen), { ...ask, tools });
    assert.deepEqual(seen.map((b) => b.tools[0].type), ["web_search", "web_search", "web_search_preview", "web_search_preview"]);
  });

  it("an effort the model refuses is left out, instead of failing every call", async () => {
    const http = require("node:http");
    const seen = [];
    const stub = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        const body = JSON.parse(raw);
        seen.push(body);
        const effort = body.reasoning ? body.reasoning.effort : "medium";
        if (!["none", "low", "medium", "high", "xhigh", "max"].includes(effort)) {
          res.writeHead(400, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: {
            message: `Unsupported value: '${effort}' is not supported with the '${body.model}' model.`,
            type: "invalid_request_error", param: "reasoning.effort", code: "unsupported_value"
          } }));
        }
        if (body.input === "bad") {
          res.writeHead(400, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: { message: "Invalid input.", type: "invalid_request_error", param: "input" } }));
        }
        const response = { id: "r", object: "response", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok", annotations: [] }] }], usage: null };
        if (!body.stream) {
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify(response));
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const d of [{ type: "response.output_text.delta", delta: "ok" }, { type: "response.completed", response }]) res.write(`event: ${d.type}\ndata: ${JSON.stringify(d)}\n\n`);
        res.end();
      });
    });
    await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
    const saved = process.env.OPENAI_BASE_URL;
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${stub.address().port}`;
    try {
      const service = (config) => new OpenAIService({ apiKey: "sk-test", model: "gpt-6-luna", maxOutputTokens: 100, reasoningEffort: "minimal", retries: 0, timeoutMs: 5000, ...config });
      assert.equal((await service().generateStream(ask)).text, "ok");
      assert.deepEqual(seen.map((b) => b.reasoning), [{ effort: "minimal" }, undefined]);
      assert.equal(seen[1].max_output_tokens, 25_100);

      // Known from now on: one request a call, also from a service made later.
      assert.equal((await service().generate(ask)).text, "ok");
      assert.equal(seen.length, 3);
      assert.equal(seen[2].reasoning, undefined);

      // A value it takes is still sent, and another refusal is not tried again.
      await assert.rejects(service({ reasoningEffort: "low" }).generate({ ...ask, userPrompt: "bad" }), /rejected the request \(400\): .*Invalid input/);
      assert.equal(seen.length, 4);
      assert.deepEqual(seen[3].reasoning, { effort: "low" });
    } finally {
      if (saved === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = saved;
      await new Promise((resolve) => stub.close(resolve));
    }
  });
});

describe("OpenAI calls: failure reason, stream timeout, cancel", () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function bare(config = {}) {
    return new OpenAIService({ apiKey: "sk-test", model: "gpt-4.1-mini", maxOutputTokens: 100, reasoningEffort: "", retries: 1, timeoutMs: 5000, ...config });
  }

  // Waits, or fails at once when the request is aborted, as the real client does.
  const waitOrAbort = (ms, signal) => new Promise((resolve, reject) => {
    const aborted = () => reject(Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" }));
    if (signal.aborted) return aborted();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); aborted(); }, { once: true });
  });

  // A stream that sends `count` pieces, `gapMs` apart, and stops when its request is aborted.
  function steadyStream(count, gapMs) {
    return async (_body, options) => (async function* () {
      for (let i = 0; i < count; i += 1) {
        await waitOrAbort(gapMs, options.signal);
        yield { type: "response.output_text.delta", delta: `piece${i} ` };
      }
      yield { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }, output: [] } };
    })();
  }

  it("the error after retries says what went wrong (a rate limit)", async () => {
    const service = bare();
    let calls = 0;
    service.client = { responses: { create: async () => { calls += 1; throw Object.assign(new Error("429 Rate limit reached for requests"), { status: 429 }); } } };
    await assert.rejects(
      service.generateStream({ systemPrompt: "s", userPrompt: "u" }),
      (err) => {
        assert.equal(err.statusCode, 502);
        assert.match(err.message, /^OpenAI did not answer after 2 tries: rate limited \(429\): 429 Rate limit reached for requests\.$/);
        return true;
      }
    );
    assert.equal(calls, 2);
  });

  it("a long reply that keeps streaming is not cut off by the timeout", async () => {
    const service = bare({ timeoutMs: 120, retries: 0 });
    let calls = 0;
    const stream = steadyStream(10, 40); // 400 ms in all, never 120 ms without data
    service.client = { responses: { create: (body, options) => { calls += 1; return stream(body, options); } } };
    const result = await service.generateStream({ systemPrompt: "s", userPrompt: "u" });
    assert.match(result.text, /^piece0 .*piece9$/);
    assert.equal(calls, 1);
  });

  it("a stream that goes quiet still times out, and says so", async () => {
    const service = bare({ timeoutMs: 1000, retries: 0 });
    service.client = { responses: { create: steadyStream(3, 30000) } };
    const started = Date.now();
    await assert.rejects(
      service.generateStream({ systemPrompt: "s", userPrompt: "u" }),
      /^AppError: OpenAI did not answer after 1 try: no data arrived for 1 second \(timeout\)\.$/
    );
    assert.ok(Date.now() - started < 3000);
  });

  it("a failing call is sent exactly as many times as the message says (no hidden SDK retries)", async () => {
    const http = require("node:http");
    let requests = 0;
    const stub = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        requests += 1;
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "server_error", message: "Internal server error" } }));
      });
    });
    await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
    const saved = process.env.OPENAI_BASE_URL;
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${stub.address().port}`;
    try {
      const service = new OpenAIService({ apiKey: "sk-test", model: "gpt-4.1-mini", maxOutputTokens: 100, temperature: 0.2, retries: 1, timeoutMs: 5000 });
      await assert.rejects(service.generate({ systemPrompt: "s", userPrompt: "u" }), /did not answer after 2 tries/);
      assert.equal(requests, 2);
    } finally {
      if (saved === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = saved;
      await new Promise((resolve) => stub.close(resolve));
    }
  });

  it("cancelling stops the call in flight and is not retried", async () => {
    const service = bare({ retries: 2 });
    let calls = 0;
    const stream = steadyStream(50, 20);
    service.client = { responses: { create: (body, options) => { calls += 1; return stream(body, options); } } };
    const controller = new AbortController();
    const pending = service.generateStream({ systemPrompt: "s", userPrompt: "u", signal: controller.signal });
    setTimeout(() => controller.abort(), 70);
    const started = Date.now();
    await assert.rejects(pending, (err) => {
      assert.equal(err.cancelled, true);
      assert.equal(err.noRetry, true);
      assert.equal(err.message, "The discussion was cancelled.");
      return true;
    });
    assert.ok(Date.now() - started < 500);
    assert.equal(calls, 1);

    // Already cancelled: no request is made at all.
    await assert.rejects(service.generate({ systemPrompt: "s", userPrompt: "u", signal: controller.signal }), /cancelled/);
    assert.equal(calls, 1);
  });
});

describe("A request the model declines", () => {
  const refusal = { id: "r", output: [{ type: "message", content: [{ type: "refusal", refusal: "I can't help with that." }] }], output_text: "", usage: null };

  it("fails once, with a plain message, streamed or not", async () => {
    const seen = [];
    const service = serviceWith({ retries: 2 }, seen);
    let streamEnd = { ...refusal };
    service.client.responses.create = async (body) => {
      seen.push(body);
      if (!body.stream) return { status: "completed", ...refusal };
      return (async function* () {
        yield { type: "response.refusal.delta", delta: "I can't" };
        yield { type: "response.completed", response: streamEnd };
      })();
    };
    const declined = (err) => err.noRetry === true && err.statusCode === 422 && err.message === "The model declined this request. Try rewording the topic.";
    await assert.rejects(service.generate({ systemPrompt: "s", userPrompt: "u" }), declined);
    await assert.rejects(service.generateStream({ systemPrompt: "s", userPrompt: "u" }), declined);
    streamEnd = { output: [], usage: null }; // the refusal only in the stream's own events
    await assert.rejects(service.generateStream({ systemPrompt: "s", userPrompt: "u" }), declined);
    assert.equal(seen.length, 3);
  });
});
