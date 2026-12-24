// The agent memory box after the list of agents has been fetched again, for
// example when a discussion has just added to a memory. A box with no unsaved
// edits shows the new text. One with edits is left alone, and keeps the version
// it was loaded from: saving it is then refused instead of wiping out the new
// lines. `box` is { text, loadedText, version }.
export function refreshMemoryBox(box, agent) {
  if (!agent || agent.memoryVersion === box.version || box.text !== box.loadedText) return box;
  return openMemoryBox(agent);
}

// The box for an agent just chosen, or loaded again on purpose.
export function openMemoryBox(agent) {
  const text = (agent && agent.memory) || "";
  return { text, loadedText: text, version: (agent && agent.memoryVersion) || "" };
}
