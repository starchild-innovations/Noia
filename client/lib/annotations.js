import { api } from "./api.js";

// The notes saved on a run, fetched once and shared by all its message cards.
// Only the run last asked for is kept.
let cached = { runId: null, promise: null };

export function loadAnnotations(runId) {
  if (!runId) return Promise.resolve([]);
  if (cached.runId !== runId || !cached.promise) {
    const promise = api.getAnnotations(runId)
      .then((data) => data.annotations || [])
      .catch(() => {
        // Not kept: the next card asks again.
        if (cached.promise === promise) cached = { runId: null, promise: null };
        return [];
      });
    cached = { runId, promise };
  }
  return cached.promise;
}

// Call after a note is added or deleted, so the next load fetches the new list.
export function forgetAnnotations(runId) {
  if (cached.runId === runId) cached = { runId: null, promise: null };
}

// The notes that belong on one message card.
export function annotationsFor(list, round, agentId) {
  return (list || []).filter((a) => a.round === round && a.agentId === agentId);
}

// Saved notes first, then any added on the page that the saved list does not hold yet.
export function mergeAnnotations(saved, shown) {
  const ids = new Set(saved.map((a) => a.id));
  return [...saved, ...(shown || []).filter((a) => !ids.has(a.id))];
}
