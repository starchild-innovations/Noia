const { randomUUID } = require("crypto");
const fs = require("fs/promises");
const { PDFParse } = require("pdf-parse");
const { AppError } = require("../utils/errors");
const { logger } = require("../utils/logger");

const ARXIV_TIMEOUT_MS = 30_000;
const ARXIV_MAX_BYTES = 50 * 1024 * 1024;

// The longest passage a document is split into, and how many are sent for
// embedding in one request.
const PASSAGE_CHARS = 1000;
const EMBED_BATCH = 100;
const PASSAGES_PER_DOCUMENT = 5;
// The most a prompt gets from one document, and from all documents of a run. Five
// whole passages fit for up to nine documents. A document stored by v0.1.24 or
// earlier can hold a passage as long as the whole file; it is cut to fit.
const DOCUMENT_PROMPT_CHARS = 8000;
const RUN_PROMPT_CHARS = 48_000;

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

// Where a piece of `text` that starts at `from` and may be `max` long should end:
// after a sentence or a line, else between two words, else (text without spaces) at `max`.
function cutPoint(text, from, max) {
  const window = text.slice(from, from + max + 1);
  const least = Math.floor(max / 2);
  let cut = -1;
  for (const match of window.matchAll(/[.!?](?=\s)|\n/g)) {
    const end = match[0] === "\n" ? match.index : match.index + 1;
    if (end >= least && end <= max) cut = end;
  }
  for (let i = max; cut < 0 && i >= least; i -= 1) {
    if (/\s/.test(window[i])) cut = i;
  }
  if (cut < 0) cut = /[\uD800-\uDBFF]/.test(window[max - 1]) ? max - 1 : max; // not between the halves of one character
  return from + Math.max(cut, 1);
}

// A paragraph as pieces of at most `max` characters.
function splitParagraph(text, max) {
  const pieces = [];
  let at = 0;
  while (text.length - at > max) {
    const left = text.length - at;
    // The last two pieces share what is left, so that no scrap remains at the end.
    const end = cutPoint(text, at, left < max * 1.5 ? Math.ceil(left / 2) : max);
    pieces.push(text.slice(at, end).trim());
    at = end;
  }
  pieces.push(text.slice(at).trim());
  return pieces.filter(Boolean);
}

// As many of the passages, best first, as fit in `room` characters. One that does
// not fit is cut, and nothing follows it.
function fitPassages(passages, room) {
  const parts = [];
  let left = room;
  for (const passage of passages) {
    if (passage.length > left) {
      if (left >= 100) parts.push(passage.slice(0, cutPoint(passage, 0, left)).trim());
      break;
    }
    parts.push(passage);
    left -= passage.length + 2;
  }
  return parts.join("\n\n");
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
            const relevant = this.embeddingService.searchSimilar(queryEmbedding, searchable, PASSAGES_PER_DOCUMENT);
            const room = Math.min(DOCUMENT_PROMPT_CHARS, Math.floor(RUN_PROMPT_CHARS / docIds.length));
            text = fitPassages(relevant.map((r) => r.text), room);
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

  async _chunkAndEmbed(text, chunkSize = PASSAGE_CHARS) {
    const chunks = [];
    // Windows files end their lines with \r\n, and a blank line may hold spaces.
    const paragraphs = text.replace(/\r\n?/g, "\n").split(/\n(?:[ \t]*\n)+/)
      .flatMap((para) => splitParagraph(para, chunkSize));
    let current = "";

    for (const para of paragraphs) {
      if (current.length + 2 + para.length > chunkSize && current.length > 0) {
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
    for (let i = 0; i < meaningful.length; i += EMBED_BATCH) {
      const batch = meaningful.slice(i, i + EMBED_BATCH);
      const embeddings = await this._embedPassages(batch);
      batch.forEach((chunk, n) => embedded.push({ text: chunk, embedding: embeddings[n] || [] }));
    }
    return embedded;
  }

  // One request for many passages. A failed one is tried once more; after that
  // these passages are kept without an embedding, so a search does not find them.
  async _embedPassages(texts) {
    try {
      return await this.embeddingService.embedBatch(texts);
    } catch {
      try {
        return await this.embeddingService.embedBatch(texts);
      } catch (error) {
        logger.warn("Some passages of a document could not be embedded", { passages: texts.length, error: error.message });
        return [];
      }
    }
  }
}

module.exports = { DocumentService };
