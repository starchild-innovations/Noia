const { AppError } = require("../utils/errors");

const AGENT_REQUIRED_SECTIONS = [
  "Position:",
  "Supporting Reasoning:",
  "Confidence Level:",
  "Claim Classification",
  "Main Uncertainty:",
  "Critique of Others:",
  "Revised View:"
];

const FINAL_REQUIRED_SECTIONS = [
  "1. Topic",
  "2. Executive Summary",
  "3. Known / Established Points",
  "4. Most Promising Hypotheses",
  "5. Major Objections / Risks",
  "6. Proposed Experiments or Validation Steps",
  "7. Unresolved Disagreements",
  "8. Confidence / Uncertainty Summary",
  "9. Suggested Next Research Directions",
  "10. Safety Note / Disclaimer"
];

// A text field from a request: missing is empty, anything that is not text is refused.
function textField(value, label) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new AppError(`${label} must be text.`, 400);
  return value.trim();
}

const FINAL_STAGE = "final-synthesis";

// True when these stages end with the one in which the coordinator writes the
// report. Without it a run would finish, be paid for, and have no report.
function endsWithReport(stages) {
  return stages.length > 0 && stages[stages.length - 1].name === FINAL_STAGE;
}

const NOT_WRITTEN = "Not written: the reply was cut off before this section.";

function validateDiscussionRequest(payload) {
  const topic = textField(payload.topic, "Topic");
  const title = textField(payload.title, "Title");
  const rounds = Number(payload.rounds || 4);

  if (!topic) {
    throw new AppError("Topic is required.", 400);
  }

  if (rounds < 2 || rounds > 8 || !Number.isInteger(rounds)) {
    throw new AppError("Rounds must be an integer between 2 and 8.", 400);
  }

  let stages = null;
  if (Array.isArray(payload.stages) && payload.stages.length > 0) {
    if (payload.stages.length !== rounds) {
      throw new AppError(`Stages array length (${payload.stages.length}) must equal rounds (${rounds}).`, 400);
    }
    stages = payload.stages.map((s, i) => {
      if (!s || typeof s !== "object") {
        throw new AppError(`Stage ${i + 1} must be an object with a name and an instruction.`, 400);
      }
      return {
        name: textField(s.name, `The name of stage ${i + 1}`) || (i === rounds - 1 ? FINAL_STAGE : `stage-${i + 1}`),
        instruction: textField(s.instruction, `The instruction of stage ${i + 1}`)
      };
    });
    const last = stages[rounds - 1];
    if (/^final[\s_-]*synthesis$/i.test(last.name)) last.name = FINAL_STAGE;
    if (!endsWithReport(stages)) {
      throw new AppError(`The last stage must be named "${FINAL_STAGE}": the coordinator writes the final report there. It is named "${last.name}" now.`, 400);
    }
  }

  const settings = payload.settings || {};
  if (typeof settings !== "object" || Array.isArray(settings)) {
    throw new AppError("Settings must be an object.", 400);
  }
  textField(settings.model, "The model setting");
  textField(settings.reasoningEffort, "The reasoning effort setting");

  return {
    topic,
    title: title || topic.slice(0, 72),
    rounds,
    stages
  };
}

// `cutOff` is the reason when the reply stopped before it was finished: the
// sections it never reached are then named as not written, not as left out.
function ensureAgentResponseStructure(text, cutOff = null) {
  const source = (text || "").trim();

  if (!source) {
    return AGENT_REQUIRED_SECTIONS.map((section) => `${section}\nNot provided.`).join("\n\n");
  }

  const missing = AGENT_REQUIRED_SECTIONS.filter((section) => {
    return !new RegExp(section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(source);
  });

  if (missing.length === 0) {
    return source;
  }

  const fills = missing.map((section) => `${section}\n${cutOff ? NOT_WRITTEN : "Not explicitly provided."}`).join("\n\n");
  return `${source}\n\n${fills}`;
}

function ensureFinalReportStructure(text, topic, cutOff = null) {
  const source = (text || "").trim();
  const existing = source ? source.split(/\r?\n/).join("\n") : "";

  // A heading counts when it starts a line, plain ("1. Topic") or written as a
  // Markdown heading or in bold ("## 1. Topic", "**1. Topic**"), as models often do.
  const missing = FINAL_REQUIRED_SECTIONS.filter((section) => {
    const heading = section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return !new RegExp(`^[ \\t]*(?:#{1,6}[ \\t]*)?(?:\\*\\*|__)?[ \\t]*${heading}`, "im").test(existing);
  });

  if (!existing) {
    return buildFallbackFinalReport(topic);
  }

  if (missing.length === 0) {
    return existing;
  }

  const appended = missing.map((section) => `${section}\n${cutOff ? NOT_WRITTEN : "Not provided."}`).join("\n\n");
  return `${existing}\n\n${appended}`;
}

function buildFallbackFinalReport(topic) {
  return [
    "1. Topic",
    topic,
    "",
    "2. Executive Summary",
    "Insufficient model output. Please rerun discussion.",
    "",
    "3. Known / Established Points",
    "- Not provided.",
    "",
    "4. Most Promising Hypotheses",
    "- Not provided.",
    "",
    "5. Major Objections / Risks",
    "- Not provided.",
    "",
    "6. Proposed Experiments or Validation Steps",
    "- Not provided.",
    "",
    "7. Unresolved Disagreements",
    "- Not provided.",
    "",
    "8. Confidence / Uncertainty Summary",
    "- Confidence unavailable.",
    "",
    "9. Suggested Next Research Directions",
    "- Not provided.",
    "",
    "10. Safety Note / Disclaimer",
    "For research exploration only. Not professional medical advice."
  ].join("\n");
}

module.exports = {
  textField,
  validateDiscussionRequest,
  FINAL_STAGE,
  endsWithReport,
  ensureAgentResponseStructure,
  ensureFinalReportStructure,
  FINAL_REQUIRED_SECTIONS
};
