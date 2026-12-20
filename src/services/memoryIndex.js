const { logger } = require("../utils/logger");
const { chunkMemory, truncateEmbedding } = require("./embeddingService");

const RECALL_COUNT = 5;

/**
 * Builds the recall index (one embedding per memory section) for an agent's
 * stored memory. Never throws: the memory itself is already saved, and an index
 * that does not match it is ignored by recallMemory, so a failure here only
 * means the whole memory goes into the prompts until the next successful index.
 * `signal` is a discussion's cancel signal, when the index is built during a run.
 */
async function indexAgentMemory({ store, embeddingService, agentId, signal = null }) {
  if (!embeddingService || !embeddingService.isAvailable()) {
    return { indexed: false, reason: "no embedding service" };
  }
  try {
    const memory = await store.readAgentMemory(agentId);
    const chunks = chunkMemory(memory);
    if (chunks.length === 0) {
      // Nothing long enough to index: drop the old index if there is one.
      const old = await store.loadMemoryEmbeddings(agentId);
      if (old && old.chunks && old.chunks.length > 0) {
        await store.saveMemoryEmbeddings(agentId, { ...old, updatedAt: new Date().toISOString(), chunks: [] });
      }
      return { indexed: true, chunks: 0 };
    }

    const embeddings = await embeddingService.embedBatch(chunks, { signal });
    // Changed or deleted while the embeddings were on their way: whoever changed
    // it indexes the new text, and a deleted agent's folder must not come back.
    if ((await store.readAgentMemory(agentId)) !== memory) {
      return { indexed: false, reason: "memory changed while it was being indexed" };
    }
    await store.saveMemoryEmbeddings(agentId, {
      agentId,
      model: embeddingService.model,
      updatedAt: new Date().toISOString(),
      chunks: chunks.map((text, i) => ({ text, embedding: truncateEmbedding(embeddings[i]) }))
    });
    return { indexed: true, chunks: chunks.length };
  } catch (error) {
    logger.warn("Failed to index agent memory", { agentId, error: error.message });
    return { indexed: false, reason: error.message };
  }
}

/** True when the index was built from exactly this memory, with this model. */
function indexMatchesMemory(index, memory, model) {
  if (!index || !Array.isArray(index.chunks) || index.chunks.length === 0) return false;
  if (index.model && model && index.model !== model) return false;
  const chunks = chunkMemory(memory);
  return chunks.length === index.chunks.length && chunks.every((text, i) => text === index.chunks[i].text);
}

/**
 * The passages of an agent's memory most related to the topic, as text for a
 * prompt. Returns null when the index is missing or out of date; use the whole
 * memory then. The result is for prompts only and must never be saved.
 */
function recallMemory({ embeddingService, memory, index, topicEmbedding }) {
  if (!topicEmbedding || !indexMatchesMemory(index, memory, embeddingService.model)) return null;
  const relevant = embeddingService.searchSimilar(topicEmbedding, index.chunks, RECALL_COUNT);
  if (relevant.length === 0) return null;
  return "Relevant memories:\n" + relevant.map((r) => `- ${r.text}`).join("\n");
}

module.exports = { indexAgentMemory, recallMemory, indexMatchesMemory };
