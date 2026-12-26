const { randomUUID } = require("crypto");
const fs = require("fs/promises");
const { PDFParse } = require("pdf-parse");
const { AppError } = require("../utils/errors");
const { logger } = require("../utils/logger");

const ARXIV_TIMEOUT_MS = 30_000;
const ARXIV_MAX_BYTES = 50 * 1024 * 1024;

function arxivFetchError(err) {
  if (err && (err.name === "TimeoutError" || err.name === "AbortError")) {
    return new AppError(`arXiv did not send the paper within ${ARXIV_TIMEOUT_MS / 1000} seconds; try again later`, 504);
  }
  return new AppError(`Failed to fetch arXiv paper: ${err.message}`, 502);
}

// Reads a download, refusing it once it passes maxBytes.
async function readCapped(response, maxBytes) {
  const tooLarge = () => new AppError(`The arXiv PDF is larger than ${Math.round(maxBytes / 1024 / 1024)} MB, the most Noia imports`, 413);
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  if (!response.body) return Buffer.alloc(0);
  const chunks = [];
  let total = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(Buffer.from(value));
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw arxivFetchError(err);
  }
  return Buffer.concat(chunks);
}

class DocumentService {
  constructor({ store, embeddingService }) {
    this.store = store;
    this.embeddingService = embeddingService || null;
  }

  async ingestUpload(file, metadata = {}) {
    if (!file || (!file.buffer && !file.path)) {
      throw new AppError("No file provided", 400);
    }

    const id = `doc-${randomUUID().slice(0, 8)}`;
    let extractedText = "";

    // Read file content from disk (multer disk storage) or memory buffer
    const buffer = file.buffer || await fs.readFile(file.path);

    const mimeType = file.mimetype || "";
    const filename = file.originalname || "upload";

    try {
      if (mimeType === "application/pdf" || filename.endsWith(".pdf")) {
        extractedText = await this._extractPdfText(buffer);
      } else if (mimeType.startsWith("text/") || filename.endsWith(".txt") || filename.endsWith(".md")) {
        extractedText = buffer.toString("utf8");
      } else {
        throw new AppError(`Unsupported file type: ${mimeType || filename}`, 400);
      }
    } finally {
      // Clean up temp file from disk storage
      if (file.path) {
        fs.unlink(file.path).catch(() => {});
      }
    }

    const doc = {
      id,
      filename,
      source: "upload",
      title: metadata.title || filename,
      textLength: extractedText.length,
      extractedText,
      chunks: [],
      createdAt: new Date().toISOString()
    };
    if (metadata.userId) doc.userId = metadata.userId;

    if (this.embeddingService && extractedText.length > 0) {
      try {
        doc.chunks = await this._chunkAndEmbed(extractedText);
      } catch (err) {
        logger.warn("Document embedding failed, storing without embeddings", { error: err.message });
      }
    }

    await this.store.saveDocument(id, doc);
    return { id: doc.id, filename: doc.filename, title: doc.title, textLength: doc.textLength, chunksCount: doc.chunks.length, createdAt: doc.createdAt };
  }

  async ingestArxiv(arxivId, { userId } = {}) {
    if (!arxivId || typeof arxivId !== "string") {
      throw new AppError("Invalid arXiv ID", 400);
    }

    // Normalize: strip "arXiv:" prefix if present
    const cleanId = arxivId.replace(/^arxiv:/i, "").trim();
    const pdfUrl = `https://arxiv.org/pdf/${cleanId}.pdf`;

    // A time limit for the whole download, and a size limit, so a slow or huge
    // reply cannot hold the request open or fill memory.
    const signal = AbortSignal.timeout(ARXIV_TIMEOUT_MS);
    let response;
    try {
      response = await fetch(pdfUrl, { signal });
    } catch (err) {
      throw arxivFetchError(err);
    }
    if (!response.ok) {
      // Only a 404 means there is no such paper; anything else is arXiv failing.
      if (response.status === 404) throw new AppError(`arXiv has no paper ${cleanId} (404)`, 404);
      throw new AppError(`arXiv returned ${response.status} for ${cleanId}; try again later`, 502);
    }

    const buffer = await readCapped(response, ARXIV_MAX_BYTES);
    const extractedText = await this._extractPdfText(buffer);

    const id = `doc-${randomUUID().slice(0, 8)}`;
    const doc = {
      id,
      filename: `${cleanId}.pdf`,
      source: "arxiv",
      arxivId: cleanId,
      title: `arXiv:${cleanId}`,
      textLength: extractedText.length,
      extractedText,
      chunks: [],
      createdAt: new Date().toISOString()
    };
    if (userId) doc.userId = userId;

    if (this.embeddingService && extractedText.length > 0) {
      try {
        doc.chunks = await this._chunkAndEmbed(extractedText);
      } catch (err) {
        logger.warn("Document embedding failed, storing without embeddings", { error: err.message });
      }
    }

    await this.store.saveDocument(id, doc);
    return { id: doc.id, filename: doc.filename, source: doc.source, arxivId: doc.arxivId, title: doc.title, textLength: doc.textLength, chunksCount: doc.chunks.length, createdAt: doc.createdAt };
  }

  async getDocument(docId) {
    return await this.store.loadDocument(docId);
  }

  async listDocuments({ userId } = {}) {
    const docs = await this.store.listDocuments({ userId });
    return docs.map((d) => ({
      id: d.id,
      filename: d.filename,
      source: d.source,
      title: d.title,
      textLength: d.textLength,
      chunksCount: (d.chunks || []).length,
      createdAt: d.createdAt,
      userId: d.userId || null
    }));
  }

  async deleteDocument(docId) {
    await this.store.deleteDocument(docId);
  }

  // `signal` is a discussion's cancel signal: it stops an embedding call in flight.
  async getDocumentContext(docIds, query, maxChars = 8000, { signal = null } = {}) {
    if (!docIds || docIds.length === 0) return "";

    const sections = [];
    for (const docId of docIds) {
      try {
        const doc = await this.store.loadDocument(docId);
        if (!doc) continue;

        let text = "";
        // Passages imported without an OpenAI key have no embedding to search by.
        const searchable = (doc.chunks || []).filter((c) => Array.isArray(c.embedding) && c.embedding.length > 0);
        if (query && searchable.length > 0 && this.embeddingService) {
          // Vector search within document chunks
          try {
            const queryEmbedding = await this.embeddingService.embed(query, { signal });
            const relevant = this.embeddingService.searchSimilar(queryEmbedding, searchable, 5);
            text = relevant.map((r) => r.text).join("\n\n");
          } catch { /* the start of the text is used below */ }
        }
        // No search (no OpenAI key, or the call failed): the start of the document,
        // so a run never goes ahead without a document it was given.
        if (!text) text = (doc.extractedText || "").slice(0, Math.floor(maxChars / docIds.length));

        if (text) {
          sections.push(`## Document: ${doc.title || doc.filename}\n\n${text}`);
        }
      } catch (err) {
        logger.warn("Failed to load document for context", { docId, error: err.message });
      }
    }

    return sections.length > 0 ? `# Reference Documents\n\n${sections.join("\n\n---\n\n")}` : "";
  }

  async _extractPdfText(buffer) {
    // pdf-parse 2.x: a parser object per document, freed with destroy().
    // It takes over the bytes it is given, so hand it a copy.
    let parser = null;
    try {
      parser = new PDFParse({ data: new Uint8Array(buffer) });
      const result = await parser.getText();
      return ((result && result.text) || "").trim();
    } catch (err) {
      throw new AppError(`PDF extraction failed: ${err.message}`, 422);
    } finally {
      if (parser) {
        try { await parser.destroy(); } catch { /* nothing left to free */ }
      }
    }
  }

  async _chunkAndEmbed(text, chunkSize = 1000) {
    const chunks = [];
    const paragraphs = text.split(/\n\n+/);
    let current = "";

    for (const para of paragraphs) {
      if (current.length + para.length > chunkSize && current.length > 0) {
        chunks.push(current.trim());
        current = para;
      } else {
        current += (current ? "\n\n" : "") + para;
      }
    }
    if (current.trim()) chunks.push(current.trim());

    // Filter out very short chunks
    const meaningful = chunks.filter((c) => c.length > 50);

    const embedded = [];
    for (const chunk of meaningful) {
      try {
        const embedding = await this.embeddingService.embed(chunk);
        embedded.push({ text: chunk, embedding });
      } catch {
        embedded.push({ text: chunk, embedding: [] });
      }
    }
    return embedded;
  }
}

module.exports = { DocumentService };
