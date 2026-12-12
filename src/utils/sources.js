// Web sources come from a search provider or a model reply, so their titles and
// addresses are untrusted: only plain http(s) addresses are kept.
const MAX_URL = 2048;
const MAX_TITLE = 300;

function safeWebUrl(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > MAX_URL) return null;
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** One source per address, with a one-line title; anything else is dropped. */
function cleanSources(sources, extra = {}) {
  const seen = new Set();
  const cleaned = [];
  for (const source of Array.isArray(sources) ? sources : []) {
    const url = safeWebUrl(source && source.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    cleaned.push({
      ...source,
      title: String(source.title || "").replace(/\s+/g, " ").trim().slice(0, MAX_TITLE),
      url,
      ...extra
    });
  }
  return cleaned;
}

/** Adds sources to a list, skipping addresses that are already in it. */
function mergeSources(existing, added) {
  const merged = Array.isArray(existing) ? [...existing] : [];
  const seen = new Set(merged.map((s) => s && s.url));
  for (const source of added || []) {
    if (seen.has(source.url)) continue;
    seen.add(source.url);
    merged.push(source);
  }
  return merged;
}

module.exports = { safeWebUrl, cleanSources, mergeSources };
