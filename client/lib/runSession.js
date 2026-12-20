// Which running discussion this browser tab started. A reload reattaches to that
// run only: on a shared server another person's run is left alone, and its
// Cancel button is not offered here. Kept in sessionStorage, so it lasts for the
// tab, through reloads.
const KEY = "noia.myRunId";

function tabStorage() {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null; // storage turned off in this browser
  }
}

export function rememberMyRun(runId, store = tabStorage()) {
  try { if (store && runId) store.setItem(KEY, runId); } catch { /* storage full or off */ }
}

export function forgetMyRun(store = tabStorage()) {
  try { if (store) store.removeItem(KEY); } catch { /* storage off */ }
}

// The run to reattach to after a reload: the one this tab started, if the
// server still lists it as running. Otherwise null (and the stale id is dropped).
export function runToReattach(activeRunIds, store = tabStorage()) {
  let mine = null;
  try { mine = store ? store.getItem(KEY) : null; } catch { /* storage off */ }
  if (mine && Array.isArray(activeRunIds) && activeRunIds.includes(mine)) return mine;
  if (mine) forgetMyRun(store);
  return null;
}

// After a reload the event stream only carries what happens from then on. The
// rounds the run has already finished and saved come first; a round the stream
// is still filling in keeps its live copy. A saved round wins over a live one
// with the same number: the saved copy is complete.
export function mergeFinishedRounds(saved, live) {
  const savedRounds = Array.isArray(saved) ? saved : [];
  const have = new Set(savedRounds.map((r) => r.round));
  return [...savedRounds, ...(live || []).filter((r) => !have.has(r.round))];
}
