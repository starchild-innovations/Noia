// OpenAI models that are shut down, or have a shutdown date, as listed on
// developers.openai.com/api/docs/deprecations (read 2026-12-26). Noia keeps using
// the model that is set; this is only for the warning at startup.
const OPENAI_SHUTDOWNS = {
  "gpt-4o": "2027-01-14",
  "gpt-4o-mini": "2027-01-14",
  "gpt-4.1": "2027-01-14",
  "gpt-4.1-mini": "2027-01-14",
  "gpt-5.4-nano": "2027-04-01",
  "gpt-5": "2026-12-11",
  "gpt-5-mini": "2026-12-11",
  "gpt-5-nano": "2026-12-11",
  "o3": "2026-12-11",
  "o3-mini": "2026-10-23",
  "o4-mini": "2026-10-23",
  "gpt-4.1-nano": "2026-10-23",
  "gpt-4o-2024-05-13": "2026-10-23"
};

/** One plain line about a model with a shutdown date, or null for any other model. */
function retiredModelWarning(model, now = new Date()) {
  const name = String(model || "").trim().toLowerCase();
  // A dated version goes with its model, unless it is listed itself.
  const day = OPENAI_SHUTDOWNS[name] || OPENAI_SHUTDOWNS[name.replace(/-\d{4}-\d{2}-\d{2}$/, "")];
  if (!day) return null;
  const date = new Date(`${day}T00:00:00Z`);
  const when = date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const what = now >= date
    ? `OpenAI shut down ${name} on ${when}, so discussions will fail.`
    : `OpenAI shuts down ${name} on ${when}; discussions will fail from then on.`;
  return `${what} Set OPENAI_MODEL=gpt-6-luna (Noia's default) in .env and restart.`;
}

module.exports = { retiredModelWarning };
