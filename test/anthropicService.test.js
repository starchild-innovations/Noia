const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { AnthropicService } = require("../src/services/anthropicService");

function serviceWith(config = {}) {
  return new AnthropicService({ apiKey: "sk-ant-test", model: "claude-sonnet-5-5", maxOutputTokens: 1000, retries: 1, timeoutMs: 5000, ...config });
}

const abortError = () => Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" });

// Stands in for the SDK's message stream: sends `count` events `gapMs` apart,
// then the finished message; fails at once when its request is aborted.
function steadyStream(count, gapMs, record) {
  return (_body, options) => {
    if (record) record.calls += 1;
    const handlers = {};
    const emit = (event, ...args) => (handlers[event] || []).forEach((fn) => fn(...args));
    return {
      on(event, fn) { (handlers[event] = handlers[event] || []).push(fn); return this; },
      finalMessage() {
        return new Promise((resolve, reject) => {
          if (options.signal.aborted) return reject(abortError());
          let sent = 0;
          let text = "";
          const timer = setInterval(() => {
            sent += 1;
            text += `piece${sent} `;
            emit("streamEvent", { type: "content_block_delta" }, {});
            emit("text", `piece${sent} `);
            if (sent >= count) {
              clearInterval(timer);
              resolve({ stop_reason: "end_turn", content: [{ type: "text", text }], usage: { input_tokens: 10, output_tokens: 5 } });
            }
          }, gapMs);
          options.signal.addEventListener("abort", () => { clearInterval(timer); reject(abortError()); }, { once: true });
        });
      }
    };
  };
}

describe("Anthropic calls: failure reason, stream timeout, cancel", () => {
  it("the error after retries says what went wrong (overloaded)", async () => {
    const service = serviceWith();
    let calls = 0;
    const overloaded = () => Object.assign(new Error("529 Overloaded"), { status: 529, error: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } } });
    service.client = { messages: { create: async () => { calls += 1; throw overloaded(); } } };
    await assert.rejects(
      service.generate({ systemPrompt: "s", userPrompt: "u" }),
      (err) => {
        assert.equal(err.statusCode, 502);
        assert.equal(err.message, "Anthropic did not answer after 2 tries: the provider is overloaded (529): Overloaded.");
        return true;
      }
    );
    assert.equal(calls, 2);
  });

  it("a wrong key still stops at the first try, with its own message", async () => {
    const service = serviceWith();
    let calls = 0;
    service.client = { messages: { create: async () => { calls += 1; throw Object.assign(new Error("401 invalid x-api-key"), { status: 401 }); } } };
    await assert.rejects(service.generate({ systemPrompt: "s", userPrompt: "u" }), /rejected the API key \(401\)/);
    assert.equal(calls, 1);
  });

  it("a long reply that keeps streaming is not cut off by the timeout", async () => {
    const service = serviceWith({ timeoutMs: 150, retries: 0 });
    const record = { calls: 0 };
    const tokens = [];
    service.client = { messages: { stream: steadyStream(10, 40, record) } }; // 400 ms in all
    const result = await service.generateStream({ systemPrompt: "s", userPrompt: "u", onToken: (t) => tokens.push(t) });
    assert.match(result.text, /^piece1 .*piece10$/);
    assert.equal(tokens.length, 10);
    assert.equal(record.calls, 1);
    assert.deepEqual(result.usage, { input_tokens: 10, output_tokens: 5, total_tokens: 15 });
  });

  it("a stream that goes quiet still times out, and says so", async () => {
    const service = serviceWith({ timeoutMs: 1000, retries: 0 });
    service.client = { messages: { stream: steadyStream(3, 30000) } };
    const started = Date.now();
    await assert.rejects(
      service.generateStream({ systemPrompt: "s", userPrompt: "u" }),
      /^AppError: Anthropic did not answer after 1 try: no data arrived for 1 second \(timeout\)\.$/
    );
    assert.ok(Date.now() - started < 3000);
  });

  it("a large output ceiling does not break calls that are not streamed", async () => {
    const http = require("node:http");
    const bodies = [];
    const stub = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => { raw += d; });
      req.on("end", () => {
        bodies.push(JSON.parse(raw));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", stop_reason: "end_turn",
          content: [{ type: "text", text: "A title" }], usage: { input_tokens: 5, output_tokens: 2 } }));
      });
    });
    await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
    const saved = process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${stub.address().port}`;
    try {
      const service = serviceWith({ maxOutputTokens: 64000, retries: 0 });
      const result = await service.generate({ systemPrompt: "s", userPrompt: "u" });
      assert.equal(result.text, "A title");
      assert.equal(bodies[0].max_tokens, 64000);
      assert.equal(bodies[0].stream, undefined);
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = saved;
      await new Promise((resolve) => stub.close(resolve));
    }
  });

  it("a failing call is sent exactly as many times as the message says (no hidden SDK retries)", async () => {
    const http = require("node:http");
    let requests = 0;
    const stub = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        requests += 1;
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "Internal server error" } }));
      });
    });
    await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
    const saved = process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${stub.address().port}`;
    try {
      const service = serviceWith({ retries: 1 });
      await assert.rejects(service.generate({ systemPrompt: "s", userPrompt: "u" }), /did not answer after 2 tries/);
      assert.equal(requests, 2);
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = saved;
      await new Promise((resolve) => stub.close(resolve));
    }
  });

  it("cancelling stops the call in flight and is not retried", async () => {
    const service = serviceWith({ retries: 2 });
    const record = { calls: 0 };
    service.client = { messages: { stream: steadyStream(100, 20, record), create: async () => { record.calls += 1; return {}; } } };
    const controller = new AbortController();
    const pending = service.generateStream({ systemPrompt: "s", userPrompt: "u", signal: controller.signal });
    setTimeout(() => controller.abort(), 70);
    const started = Date.now();
    await assert.rejects(pending, (err) => {
      assert.equal(err.name, "RunCancelledError");
      assert.equal(err.cancelled, true);
      assert.equal(err.noRetry, true);
      return true;
    });
    assert.ok(Date.now() - started < 500);
    assert.equal(record.calls, 1);

    // Already cancelled: no request is made at all.
    await assert.rejects(service.generate({ systemPrompt: "s", userPrompt: "u", signal: controller.signal }), /cancelled/);
    assert.equal(record.calls, 1);
  });
});
