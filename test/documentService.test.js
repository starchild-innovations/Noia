const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const { DocumentService } = require("../src/services/documentService");

let tmpDir;
let store;
let documentService;

async function setup() {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "noia-doc-test-"));
  const dirs = ["runs", "agents", "exports", "topics", "templates", "users", "documents"];
  for (const d of dirs) await fs.mkdir(path.join(tmpDir, d), { recursive: true });

  const { FileStore } = require("../src/storage/fileStore");
  store = new FileStore(tmpDir);
  documentService = new DocumentService({ store, embeddingService: null });
}

async function cleanup() {
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
}

describe("DocumentService", () => {
  beforeEach(async () => {
    await setup();
  });

  afterEach(async () => {
    await cleanup();
  });

  it("ingestUpload stores a text file", async () => {
    const file = {
      buffer: Buffer.from("This is test content for a plain text document."),
      mimetype: "text/plain",
      originalname: "test.txt"
    };

    const result = await documentService.ingestUpload(file);
    assert.ok(result.id.startsWith("doc-"));
    assert.equal(result.filename, "test.txt");
    assert.ok(result.textLength > 0);
    assert.ok(result.createdAt);
  });

  it("ingestUpload throws for unsupported file type", async () => {
    const file = {
      buffer: Buffer.from("binary data"),
      mimetype: "application/octet-stream",
      originalname: "data.bin"
    };

    await assert.rejects(
      () => documentService.ingestUpload(file),
      (err) => err.statusCode === 400
    );
  });

  it("ingestUpload throws when no file provided", async () => {
    await assert.rejects(
      () => documentService.ingestUpload(null),
      (err) => err.statusCode === 400
    );
  });

  it("getDocument returns stored document", async () => {
    const file = {
      buffer: Buffer.from("Document content here."),
      mimetype: "text/plain",
      originalname: "readme.txt"
    };
    const result = await documentService.ingestUpload(file);

    const doc = await documentService.getDocument(result.id);
    assert.equal(doc.id, result.id);
    assert.equal(doc.extractedText, "Document content here.");
  });

  it("listDocuments returns all documents", async () => {
    await documentService.ingestUpload({
      buffer: Buffer.from("Doc 1"),
      mimetype: "text/plain",
      originalname: "a.txt"
    });
    await documentService.ingestUpload({
      buffer: Buffer.from("Doc 2"),
      mimetype: "text/plain",
      originalname: "b.txt"
    });

    const docs = await documentService.listDocuments();
    assert.equal(docs.length, 2);
    assert.ok(docs[0].id);
    assert.ok(docs[0].filename);
  });

  it("deleteDocument removes document", async () => {
    const result = await documentService.ingestUpload({
      buffer: Buffer.from("To delete"),
      mimetype: "text/plain",
      originalname: "del.txt"
    });

    await documentService.deleteDocument(result.id);

    await assert.rejects(
      () => documentService.getDocument(result.id),
      (err) => err.statusCode === 404
    );
  });

  it("getDocumentContext returns empty string for no docIds", async () => {
    const ctx = await documentService.getDocumentContext([], "query");
    assert.equal(ctx, "");
  });

  it("getDocumentContext returns truncated text without embeddings", async () => {
    const result = await documentService.ingestUpload({
      buffer: Buffer.from("Important research findings about neural networks and deep learning applications."),
      mimetype: "text/plain",
      originalname: "research.txt"
    });

    const ctx = await documentService.getDocumentContext([result.id], "neural networks");
    assert.ok(ctx.includes("Reference Documents"));
    assert.ok(ctx.includes("research.txt"));
    assert.ok(ctx.includes("neural networks"));
  });

  it("a run gets the start of a document that has no embeddings to search by", async () => {
    const { EmbeddingService } = require("../src/services/embeddingService");
    const text = Array.from({ length: 12 }, (_, i) => `ZETA finding ${i + 1}. ${"More detail. ".repeat(40)}`).join("\n\n");
    const upload = (service) => service.ingestUpload({ buffer: Buffer.from(text), mimetype: "text/plain", originalname: "paper.txt" });

    // No OpenAI key: the service is there, but answers null.
    const keyless = new DocumentService({ store, embeddingService: new EmbeddingService({ apiKey: "" }) });
    const doc = await upload(keyless);
    assert.ok(doc.chunksCount > 0);
    const context = await keyless.getDocumentContext([doc.id], "coatings", 1000);
    assert.ok(context.includes("ZETA finding 1."));
    assert.ok(context.length < 1200);

    // A key added later cannot search passages that were stored without one.
    let asked = 0;
    const keyed = { embed: async () => { asked += 1; return [1, 0]; }, embedBatch: async (texts) => texts.map(() => [1, 0]), searchSimilar: (_q, chunks) => chunks.slice(-1) };
    const later = new DocumentService({ store, embeddingService: keyed });
    assert.equal(await later.getDocumentContext([doc.id], "coatings", 1000), context);
    assert.equal(asked, 0);

    // With embeddings, the search decides.
    const searched = await later.getDocumentContext([(await upload(later)).id], "coatings", 1000);
    assert.ok(searched.includes("ZETA finding 12."));
    assert.ok(!searched.includes("ZETA finding 1."));
  });

  it("getDocumentContext handles missing documents gracefully", async () => {
    const ctx = await documentService.getDocumentContext(["doc-nonexistent"], "query");
    assert.equal(ctx, "");
  });

  it("ingestUpload accepts .md files", async () => {
    const file = {
      buffer: Buffer.from("# Heading\n\nSome markdown content."),
      mimetype: "text/markdown",
      originalname: "notes.md"
    };

    const result = await documentService.ingestUpload(file);
    assert.ok(result.id.startsWith("doc-"));
    assert.ok(result.textLength > 0);
  });

  it("ingestUpload with custom title", async () => {
    const file = {
      buffer: Buffer.from("Content"),
      mimetype: "text/plain",
      originalname: "file.txt"
    };

    const result = await documentService.ingestUpload(file, { title: "Custom Title" });
    assert.equal(result.title, "Custom Title");
  });
});

describe("DocumentService with SqliteStore", () => {
  let sqliteStore;
  let sqliteDocService;

  beforeEach(() => {
    const { SqliteStore } = require("../src/storage/sqliteStore");
    sqliteStore = new SqliteStore(":memory:");
    sqliteDocService = new DocumentService({ store: sqliteStore, embeddingService: null });
  });

  afterEach(() => {
    sqliteStore.close();
  });

  it("stores and retrieves document via SQLite", async () => {
    const file = {
      buffer: Buffer.from("SQLite document test content."),
      mimetype: "text/plain",
      originalname: "sqlite-test.txt"
    };

    const result = await sqliteDocService.ingestUpload(file);
    const doc = await sqliteDocService.getDocument(result.id);
    assert.equal(doc.extractedText, "SQLite document test content.");
  });

  it("lists and deletes documents via SQLite", async () => {
    await sqliteDocService.ingestUpload({
      buffer: Buffer.from("A"),
      mimetype: "text/plain",
      originalname: "a.txt"
    });
    const result = await sqliteDocService.ingestUpload({
      buffer: Buffer.from("B"),
      mimetype: "text/plain",
      originalname: "b.txt"
    });

    let docs = await sqliteDocService.listDocuments();
    assert.equal(docs.length, 2);

    await sqliteDocService.deleteDocument(result.id);
    docs = await sqliteDocService.listDocuments();
    assert.equal(docs.length, 1);
  });
});

describe("DocumentService PDF text", () => {
  const { makePdf } = require("./helpers/makePdf");

  beforeEach(async () => {
    await setup();
  });

  afterEach(async () => {
    await cleanup();
  });

  it("ingestUpload extracts the text of a PDF", async () => {
    const buffer = makePdf("Perovskite stability notes");
    const result = await documentService.ingestUpload({ buffer, mimetype: "application/pdf", originalname: "notes.pdf" });
    assert.ok(result.textLength > 0);
    const doc = await documentService.getDocument(result.id);
    assert.match(doc.extractedText, /Perovskite stability notes/);
    // The caller's bytes are left as they were.
    assert.equal(buffer.subarray(0, 8).toString("latin1"), "%PDF-1.4");
  });

  it("a PDF named only by its file extension is read too", async () => {
    const result = await documentService.ingestUpload({ buffer: makePdf("By extension"), mimetype: "application/octet-stream", originalname: "paper.pdf" });
    const doc = await documentService.getDocument(result.id);
    assert.match(doc.extractedText, /By extension/);
  });

  it("a file that is not a PDF fails with a 422 and a reason", async () => {
    await assert.rejects(
      () => documentService.ingestUpload({ buffer: Buffer.from("not a pdf at all"), mimetype: "application/pdf", originalname: "bad.pdf" }),
      (err) => err.statusCode === 422 && /^PDF extraction failed: /.test(err.message) && !/is not a function/.test(err.message)
    );
  });

  it("ingestArxiv reads the PDF it downloads", async (t) => {
    const pdf = makePdf("An arXiv paper about tandem cells");
    const requested = [];
    t.mock.method(globalThis, "fetch", async (url) => {
      requested.push(String(url));
      return new Response(pdf, { status: 200, headers: { "content-type": "application/pdf" } });
    });
    const result = await documentService.ingestArxiv("arXiv:2401.00001");
    assert.deepEqual(requested, ["https://arxiv.org/pdf/2401.00001.pdf"]);
    assert.equal(result.source, "arxiv");
    const doc = await documentService.getDocument(result.id);
    assert.match(doc.extractedText, /An arXiv paper about tandem cells/);
  });

  it("ingestArxiv: a missing paper is a 404, an arXiv failure is not", async (t) => {
    let status = 404;
    t.mock.method(globalThis, "fetch", async () => new Response("nope", { status }));
    await assert.rejects(() => documentService.ingestArxiv("2401.99999"),
      (err) => err.statusCode === 404 && /no paper 2401\.99999/.test(err.message));
    status = 503;
    await assert.rejects(() => documentService.ingestArxiv("2401.99999"),
      (err) => err.statusCode === 502 && /arXiv returned 503/.test(err.message));
  });

  it("ingestArxiv: gives up on a slow download and refuses a huge one", async (t) => {
    let seenSignal = null;
    t.mock.method(globalThis, "fetch", async (_url, opts) => {
      seenSignal = opts && opts.signal;
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    await assert.rejects(() => documentService.ingestArxiv("2401.00002"),
      (err) => err.statusCode === 504 && /within 30 seconds/.test(err.message));
    assert.ok(seenSignal, "the download has a time limit");

    t.mock.restoreAll();
    t.mock.method(globalThis, "fetch", async () => new Response("x", { status: 200, headers: { "content-length": String(60 * 1024 * 1024) } }));
    await assert.rejects(() => documentService.ingestArxiv("2401.00003"), (err) => err.statusCode === 413);

    // No size given: counted while it downloads.
    t.mock.restoreAll();
    const mb = new Uint8Array(1024 * 1024);
    t.mock.method(globalThis, "fetch", async () => {
      let sent = 0;
      const body = new ReadableStream({ pull(c) { if (sent++ < 60) c.enqueue(mb); else c.close(); } });
      return new Response(body, { status: 200 });
    });
    await assert.rejects(() => documentService.ingestArxiv("2401.00004"), (err) => err.statusCode === 413);
  });
});

describe("How much of a document a prompt gets", () => {
  const { EmbeddingService } = require("../src/services/embeddingService");
  const para = (i) => `Paragraph ${i} about coatings. ${"Lorem ipsum dolor sit amet. ".repeat(12)}`.trim();
  const upload = (service, text) => service.ingestUpload({ buffer: Buffer.from(text), mimetype: "text/plain", originalname: "paper.txt" });
  let requests;
  let service;

  beforeEach(async () => {
    await setup();
    requests = [];
    // The real search, with made-up embeddings.
    const embeddings = new EmbeddingService({ apiKey: "sk-test" });
    embeddings.client = { embeddings: { create: async ({ input }) => {
      requests.push([].concat(input).length);
      return { data: [].concat(input).map((text) => ({ embedding: [text.length % 7, 1] })) };
    } } };
    service = new DocumentService({ store, embeddingService: embeddings });
  });

  afterEach(async () => {
    await cleanup();
  });

  it("a Windows text file is split into the same passages as any other", async () => {
    const paragraphs = Array.from({ length: 300 }, (_, i) => para(i));
    const unix = await upload(service, paragraphs.join("\n\n"));
    const windows = await upload(service, paragraphs.join("\r\n\r\n"));
    const spaced = await upload(service, paragraphs.join("\n  \t\n"));
    assert.ok(unix.chunksCount > 100);
    assert.equal(windows.chunksCount, unix.chunksCount);
    assert.equal(spaced.chunksCount, unix.chunksCount);
    // Many passages go to OpenAI in one request.
    assert.ok(requests.length <= 6, String(requests));
    const context = await service.getDocumentContext([windows.id], "coatings");
    assert.ok(context.length > 2000 && context.length < 5200, String(context.length));
  });

  it("a paragraph without an end is cut between sentences or words, and nothing is lost", async () => {
    const words = Array.from({ length: 4000 }, (_, i) => `word${i}`);
    for (const [name, text] of [["words", words.join(" ")], ["sentences", words.join(". ")], ["lines", words.join("\r\n")]]) {
      const { chunks } = await service.getDocument((await upload(service, text)).id);
      assert.ok(chunks.length > 20, name);
      assert.ok(chunks.every((c) => c.text.length <= 1000 && c.text.length > 50), name);
      assert.deepEqual(chunks.map((c) => c.text).join(" ").replace(/\./g, "").split(/\s+/), words, name);
    }
    // Text without spaces is cut too, never through the middle of a character.
    const { chunks } = await service.getDocument((await upload(service, "a" + "\u{1F9EA}".repeat(3000))).id);
    assert.ok(chunks.length > 5);
    assert.ok(chunks.every((c) => c.text.length <= 1000 && c.text.isWellFormed()));
    assert.equal(chunks.map((c) => c.text).join("").length, 6001);
  });

  it("a document an earlier version stored as one huge passage is cut to fit", async () => {
    const text = Array.from({ length: 800 }, (_, i) => para(i)).join("\r\n\r\n");
    await store.saveDocument("doc-old", { id: "doc-old", title: "Old", extractedText: text, chunks: [{ text, embedding: [1, 1] }] });
    const context = await service.getDocumentContext(["doc-old"], "coatings");
    assert.ok(context.includes("Paragraph 0 about coatings."));
    assert.ok(context.length > 7000 && context.length < 8100, String(context.length));
  });

  it("nine documents give five passages each; more share the same room", async () => {
    const text = Array.from({ length: 30 }, (_, i) => `${i} ${"x".repeat(990)}`).join("\n\n");
    const { id } = await upload(service, text);
    const passages = (context) => (context.match(/x{990}/g) || []).length;
    assert.equal(passages(await service.getDocumentContext(Array(9).fill(id), "q")), 45);
    assert.ok((await service.getDocumentContext(Array(40).fill(id), "q")).length < 50_500);
  });

  it("a failed embedding request is tried again, then only its passages are left out of the search", async () => {
    let calls = 0;
    const flaky = new DocumentService({ store, embeddingService: { embedBatch: async (texts) => {
      calls += 1;
      if (calls <= 1 || (calls >= 3 && calls <= 4)) throw new Error("busy");
      return texts.map(() => [1, 0]);
    } } });
    const { id } = await upload(flaky, Array.from({ length: 300 }, (_, i) => para(i)).join("\n\n"));
    const { chunks } = await flaky.getDocument(id);
    assert.equal(chunks.slice(0, 100).filter((c) => c.embedding.length > 0).length, 100);
    assert.ok(chunks.slice(100).every((c) => c.embedding.length === 0));
  });
});
