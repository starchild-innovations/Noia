const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { EmbeddingService, cosineSimilarity, chunkMemory, truncateEmbedding } = require("../src/services/embeddingService");

describe("cosineSimilarity", () => {
  it("returns 1 for identical vectors", () => {
    const v = [1, 2, 3];
    const sim = cosineSimilarity(v, v);
    assert.ok(Math.abs(sim - 1) < 0.0001);
  });

  it("returns 0 for orthogonal vectors", () => {
    const a = [1, 0, 0];
    const b = [0, 1, 0];
    assert.ok(Math.abs(cosineSimilarity(a, b)) < 0.0001);
  });

  it("returns -1 for opposite vectors", () => {
    const a = [1, 0];
    const b = [-1, 0];
    assert.ok(Math.abs(cosineSimilarity(a, b) + 1) < 0.0001);
  });

  it("returns 0 for empty vectors", () => {
    assert.strictEqual(cosineSimilarity([], []), 0);
  });

  it("returns 0 for null inputs", () => {
    assert.strictEqual(cosineSimilarity(null, [1, 2]), 0);
    assert.strictEqual(cosineSimilarity([1, 2], null), 0);
  });

  it("returns 0 for mismatched lengths", () => {
    assert.strictEqual(cosineSimilarity([1, 2], [1, 2, 3]), 0);
  });
});

describe("chunkMemory", () => {
  it("returns empty for empty text", () => {
    assert.deepStrictEqual(chunkMemory(""), []);
    assert.deepStrictEqual(chunkMemory(null), []);
  });

  it("splits on ## headers", () => {
    const memory = "# Memory\nBase info here that is long enough.\n\n## Session: run-1\nLearning about science.\n\n## Session: run-2\nLearning about biology.";
    const chunks = chunkMemory(memory);
    assert.ok(chunks.length >= 2);
  });

  it("returns single chunk for text without headers", () => {
    const memory = "This is a plain memory text that has no section headers but is quite long.";
    const chunks = chunkMemory(memory);
    assert.strictEqual(chunks.length, 1);
  });

  it("filters out very short chunks", () => {
    const memory = "# Memory\n\n## A\nShort.\n\n## B\nThis is a reasonably long chunk of memory text.";
    const chunks = chunkMemory(memory);
    for (const chunk of chunks) {
      assert.ok(chunk.length > 20);
    }
  });
});

describe("truncateEmbedding", () => {
  it("truncates to 4 decimal places by default", () => {
    const emb = [0.123456789, -0.987654321];
    const result = truncateEmbedding(emb);
    assert.strictEqual(result[0], 0.1235);
    assert.strictEqual(result[1], -0.9877);
  });

  it("supports custom decimal places", () => {
    const emb = [0.123456];
    const result = truncateEmbedding(emb, 2);
    assert.strictEqual(result[0], 0.12);
  });
});

// Against a local stand-in for the OpenAI API (no network access).
describe("EmbeddingService requests", () => {
  const { before, after } = require("node:test");
  const { EmbeddingService } = require("../src/services/embeddingService");
  const { startStubProvider } = require("./helpers/stubProvider");
  const { RunCancelledError } = require("../src/services/cancellation");
  let stub;
  let savedBaseUrl;

  before(async () => {
    stub = await startStubProvider();
    savedBaseUrl = process.env.OPENAI_BASE_URL;
    process.env.OPENAI_BASE_URL = stub.baseUrl;
  });

  after(async () => {
    if (savedBaseUrl === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = savedBaseUrl;
    await stub.close();
  });

  it("the library's own retries are off and a hung call is given up after 30 seconds", () => {
    const service = new EmbeddingService({ apiKey: "sk-test" });
    assert.strictEqual(service.client.maxRetries, 0);
    assert.strictEqual(service.client.timeout, 30000);
  });

  it("returns the embedding when the provider answers", async () => {
    stub.reset();
    const service = new EmbeddingService({ apiKey: "sk-test" });
    // (The stand-in answers with plain numbers where the library asked for
    // base64, so only the shape of the result is checked here.)
    assert.ok(Array.isArray(await service.embed("a topic")));
    assert.strictEqual((await service.embedBatch(["one", "two"])).length, 2);
    assert.strictEqual(stub.embeddingCalls.length, 2);
    assert.deepStrictEqual(stub.embedded, ["a topic", "one", "two"]);
  });

  it("sends a failing request once, not three times", async () => {
    for (const status of [429, 500]) {
      stub.reset();
      stub.fail("embeddings", status);
      const service = new EmbeddingService({ apiKey: "sk-test" });
      await assert.rejects(service.embed("a topic"));
      await assert.rejects(service.embedBatch(["one", "two"]));
      assert.strictEqual(stub.embeddingCalls.length, 2, `HTTP ${status}: one request per call`);
    }
  });

  it("gives up on a provider that never answers, without sending the request again", async () => {
    stub.reset();
    stub.hold("embeddings");
    const service = new EmbeddingService({ apiKey: "sk-test", timeoutMs: 200 });
    const started = Date.now();
    await assert.rejects(service.embed("a topic"));
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
    assert.strictEqual(stub.embeddingCalls.length, 1);
    stub.release();
  });

  it("stops a request in flight when the discussion is cancelled", async () => {
    stub.reset();
    stub.hold("embeddings");
    const service = new EmbeddingService({ apiKey: "sk-test" });
    const controller = new AbortController();
    const arrived = stub.waitFor("embeddings");
    const pending = service.embedBatch(["one"], { signal: controller.signal });
    const call = await arrived;
    const started = Date.now();
    controller.abort();
    await assert.rejects(pending, RunCancelledError);
    assert.ok(Date.now() - started < 1000);
    await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(call.aborted, true);
    // Already cancelled: nothing is sent at all.
    await assert.rejects(service.embed("again", { signal: controller.signal }), RunCancelledError);
    assert.strictEqual(stub.embeddingCalls.length, 1);
    stub.release();
  });
});
