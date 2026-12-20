const OpenAI = require("openai");
const { logger } = require("../utils/logger");
const { RunCancelledError, throwIfCancelled } = require("./cancellation");

// An embedding call normally answers in a second or two. Without a limit, one
// that never answered held a discussion in "running" for good.
const DEFAULT_TIMEOUT_MS = 30000;

class EmbeddingService {
  constructor(openaiConfig) {
    this.config = openaiConfig;
    this.model = openaiConfig.embeddingModel || "text-embedding-3-small";
    this.timeoutMs = openaiConfig.timeoutMs > 0 ? openaiConfig.timeoutMs : DEFAULT_TIMEOUT_MS;
    // maxRetries 0: each embedding request is sent once. Every caller already
    // carries on without the embedding when the call fails.
    this.client = openaiConfig.apiKey
      ? new OpenAI({ apiKey: openaiConfig.apiKey, maxRetries: 0, timeout: this.timeoutMs })
      : null;
  }

  isAvailable() {
    return Boolean(this.client);
  }

  // `signal` is a discussion's cancel signal: aborting it stops the request in
  // flight, and the call then fails with RunCancelledError.
  async request(input, signal) {
    throwIfCancelled(signal);
    try {
      return await this.client.embeddings.create(
        { model: this.model, input },
        { timeout: this.timeoutMs, ...(signal ? { signal } : {}) }
      );
    } catch (error) {
      if (signal && signal.aborted) throw new RunCancelledError();
      throw error;
    }
  }

  async embed(text, { signal } = {}) {
    if (!this.client) return null;
    const response = await this.request(text.slice(0, 8000), signal);
    return response.data[0].embedding;
  }

  async embedBatch(texts, { signal } = {}) {
    if (!this.client || !texts.length) return [];
    const truncated = texts.map((t) => t.slice(0, 8000));
    const response = await this.request(truncated, signal);
    return response.data.map((d) => d.embedding);
  }

  searchSimilar(queryEmbedding, storedChunks, topK = 5) {
    if (!queryEmbedding || !storedChunks || !storedChunks.length) return [];
    const scored = storedChunks.map((chunk) => ({
      text: chunk.text,
      score: cosineSimilarity(queryEmbedding, chunk.embedding)
    }));
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }
}

function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}

function chunkMemory(memoryText) {
  if (!memoryText || !memoryText.trim()) return [];
  const sections = memoryText.split(/(?=^## )/m);
  const chunks = [];
  for (const section of sections) {
    const trimmed = section.trim();
    if (trimmed.length > 20) {
      chunks.push(trimmed);
    }
  }
  if (chunks.length === 0 && memoryText.trim().length > 20) {
    chunks.push(memoryText.trim());
  }
  return chunks;
}

function truncateEmbedding(embedding, decimals = 4) {
  const factor = Math.pow(10, decimals);
  return embedding.map((v) => Math.round(v * factor) / factor);
}

module.exports = { EmbeddingService, cosineSimilarity, chunkMemory, truncateEmbedding };
