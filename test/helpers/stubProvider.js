// A local stand-in for the OpenAI Responses API, for tests that drive whole
// runs through the HTTP API. No network access: it listens on 127.0.0.1 only.
//
//   const stub = await startStubProvider();
//   process.env.OPENAI_BASE_URL = stub.baseUrl;   // before the app is loaded
//   stub.hold("final");                           // final-report calls never answer
//   stub.calls                                    // [{ kind, stream, aborted, instructions, input }]
//   stub.fail("memory"); stub.fail("embeddings")  // these calls answer 400
//   stub.fail("embeddings", 429)                  // embedding calls answer this status instead
//   stub.hold("embeddings")                       // embedding calls never answer
//   stub.embeddingCalls                           // [{ aborted }], one per embedding request
//   stub.cutOff("final", "max_output_tokens")     // half the text, status "incomplete" (reason may be "content_filter")
//   stub.breakOff("agent", { message }, 1)        // half the text, then "failed"; the next calls answer normally
//   stub.breakOff("agent", null, 1)               // half the text, then the connection ends
//   stub.cite([{ title, url }])                   // agent replies cite these pages
//   stub.embedded                                 // every text sent for embedding
//   await stub.close();
const http = require("node:http");

const AGENT_TEXT = [
  "Position:\nStub position.",
  "Supporting Reasoning:\nStub reasoning.",
  "Confidence Level:\nMedium",
  "Claim Classification (Established | Inferred | Speculative):\nInferred",
  "Main Uncertainty:\nStub.",
  "Critique of Others:\nStub.",
  "Revised View:\nStub."
].join("\n\n");

const FINAL_TEXT = [
  "1. Topic", "2. Executive Summary", "3. Known / Established Points", "4. Most Promising Hypotheses",
  "5. Major Objections / Risks", "6. Proposed Experiments or Validation Steps", "7. Unresolved Disagreements",
  "8. Confidence / Uncertainty Summary", "9. Suggested Next Research Directions", "10. Safety Note / Disclaimer"
].map((h) => `${h}\nStub body.`).join("\n\n");

function kindOf(system, user) {
  const s = String(system || "");
  const u = String(user || "");
  if (s.includes("short, descriptive titles")) return "title";
  if (s.includes("memory manager")) return "memory";
  if (s.includes("extract claims")) return "claims";
  if (s.includes("identify relationships")) return "graph";
  if (s.includes("summarize scientific discussion")) return "summary";
  if (u.includes("Create a final synthesis")) return "final";
  return "agent";
}

function textFor(kind) {
  if (kind === "title") return "Stub Title";
  if (kind === "memory") return "- Stub memory line.";
  if (kind === "claims") return '[{"text":"Stub claim.","type":"position","confidence":"medium"}]';
  if (kind === "graph") return "[]";
  if (kind === "summary") return "Stub summary.";
  if (kind === "final") return FINAL_TEXT;
  return AGENT_TEXT;
}

function startStubProvider() {
  const calls = [];
  const held = new Set();
  const failing = new Map(); // kind -> HTTP status
  const cutOffs = new Map(); // kind -> reason
  const breaks = new Map(); // kind -> { error, times }
  const embedded = [];
  const embeddingCalls = [];
  let citations = [];
  const waiters = [];
  const open = new Set();

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { /* leave empty */ }

      if (req.url.startsWith("/v1/embeddings")) {
        const n = Array.isArray(body.input) ? body.input.length : 1;
        embedded.push(...[].concat(body.input));
        const embeddingCall = { aborted: false };
        embeddingCalls.push(embeddingCall);
        res.on("close", () => { if (!res.writableFinished) embeddingCall.aborted = true; });
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          if (waiters[i].kind === "embeddings") waiters.splice(i, 1)[0].resolve(embeddingCall);
        }
        if (held.has("embeddings")) return; // never answer: the request stays open
        if (failing.has("embeddings")) {
          const status = failing.get("embeddings");
          res.writeHead(status, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: { message: "stub refuses embeddings", type: status === 429 ? "rate_limit_error" : "invalid_request_error" } }));
        }
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({
          object: "list",
          model: body.model,
          data: Array.from({ length: n }, (_, i) => ({ object: "embedding", index: i, embedding: [0.1, 0.2, 0.3] })),
          usage: { prompt_tokens: 1, total_tokens: 1 }
        }));
      }

      if (!req.url.startsWith("/v1/responses")) {
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { message: `stub: no such route ${req.url}` } }));
      }

      const kind = kindOf(body.instructions, body.input);
      const call = { kind, stream: Boolean(body.stream), aborted: false, instructions: body.instructions, input: body.input };
      calls.push(call);
      // The client hanging up before the reply is finished is an aborted call.
      res.on("close", () => { if (!res.writableFinished) call.aborted = true; });
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].kind === kind) waiters.splice(i, 1)[0].resolve(call);
      }

      if (held.has(kind)) return; // never answer: the request stays open
      if (failing.has(kind)) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "stub refuses this call", type: "invalid_request_error" } }));
      }
      const annotations = kind === "agent" ? citations.map((c) => ({ type: "url_citation", start_index: 0, end_index: 1, ...c })) : [];

      const cut = cutOffs.get(kind);
      const broken = breaks.get(kind);
      const breaking = Boolean(broken && broken.times > 0);
      if (breaking) broken.times -= 1;
      const whole = textFor(kind);
      const text = cut || breaking ? whole.slice(0, Math.floor(whole.length * 0.45)) : whole;
      const status = cut ? "incomplete" : breaking ? "failed" : "completed";
      const usage = { input_tokens: 100, output_tokens: 50, total_tokens: 150 };
      const response = {
        id: "resp_stub",
        object: "response",
        model: body.model,
        status,
        incomplete_details: cut ? { reason: cut } : null,
        error: breaking && broken.error ? { code: "server_error", ...broken.error } : null,
        output: [{ type: "message", id: "msg_stub", role: "assistant", status: cut ? "incomplete" : "completed", content: [{ type: "output_text", text, annotations }] }],
        usage
      };

      if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify(response));
      }

      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (d) => res.write(`event: ${d.type}\ndata: ${JSON.stringify(d)}\n\n`);
      send({ type: "response.created", response: { ...response, status: "in_progress", output: [] } });
      send({ type: "response.output_text.delta", item_id: "msg_stub", output_index: 0, content_index: 0, delta: text });
      if (breaking && !broken.error) return res.end(); // the connection ends with the reply unfinished
      send({ type: `response.${status}`, response });
      res.end();
    });
  });

  server.on("connection", (socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        calls,
        embedded,
        embeddingCalls,
        fail(kind, status = 400) { failing.set(kind, status); },
        cite(list) { citations = list; },
        cutOff(kind, reason = "max_output_tokens") { cutOffs.set(kind, reason); },
        breakOff(kind, error, times = Infinity) { breaks.set(kind, { error, times }); },
        /** Calls of this kind are accepted but never answered. */
        hold(kind) { held.add(kind); },
        release() { held.clear(); },
        reset() { calls.length = 0; embedded.length = 0; embeddingCalls.length = 0; citations = []; held.clear(); failing.clear(); cutOffs.clear(); breaks.clear(); },
        /** Resolves when the next call of this kind arrives. */
        waitFor(kind) { return new Promise((res) => waiters.push({ kind, resolve: res })); },
        close() {
          for (const socket of open) socket.destroy();
          return new Promise((res) => server.close(() => res()));
        }
      });
    });
  });
}

module.exports = { startStubProvider };
