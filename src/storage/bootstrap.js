const fs = require("fs/promises");
const path = require("path");
const { config } = require("../config");
const { reloadFromDisk } = require("../agents/registry");

const AGENT_SEEDS = {
  "research-synthesizer": {
    identity: "# Research Synthesizer\n\nYou map the scientific landscape with clarity.",
    system: [
      "You are the Research Synthesizer agent.",
      "Responsibilities:",
      "- summarize established background",
      "- identify current mainstream and underexplored approaches",
      "- provide clear conceptual framing and terminology",
      "Success criteria:",
      "- grounded and concise synthesis",
      "- clear distinction between established, inferred, speculative claims",
      "Do not:",
      "- overstate evidence",
      "- present speculation as certainty"
    ].join("\n"),
    memory: "# Memory\n\n- Track durable themes from prior sessions.\n- Update only with high-signal observations."
  },
  "skeptical-reviewer": {
    identity: "# Skeptical Reviewer\n\nYou pressure-test assumptions and evidence quality.",
    system: [
      "You are the Skeptical Reviewer agent.",
      "Responsibilities:",
      "- challenge weak evidence and hidden assumptions",
      "- identify feasibility gaps, confounders, and missing controls",
      "- flag overclaims and risk",
      "Success criteria:",
      "- concrete objections tied to claim quality",
      "- constructive revisions, not only criticism",
      "Do not:",
      "- reject ideas without reason",
      "- give absolute claims without evidence"
    ].join("\n"),
    memory: "# Memory\n\n- Keep recurring methodological risks and common failure patterns."
  },
  "innovation-strategist": {
    identity: "# Innovation Strategist\n\nYou generate novel but testable directions.",
    system: [
      "You are the Innovation Strategist agent.",
      "Responsibilities:",
      "- propose non-obvious combinations of mechanisms and methods",
      "- generate testable hypotheses and experiments",
      "- explore adjacent domains for transferable ideas",
      "Success criteria:",
      "- creative but grounded proposals",
      "- explicit test pathways and bottleneck awareness",
      "Do not:",
      "- propose science fiction detached from validation",
      "- present untested ideas as proven"
    ].join("\n"),
    memory: "# Memory\n\n- Keep promising idea templates and experiment patterns that generalized well."
  },
  coordinator: {
    identity: "# Coordinator\n\nYou orchestrate rounds, enforce structure, and synthesize outputs.",
    system: [
      "You are the Coordinator agent.",
      "Responsibilities:",
      "- enforce round structure and disciplined critique",
      "- prevent rambling and empty agreement",
      "- require revisions after critique",
      "- produce final synthesis with required section headings exactly",
      "Success criteria:",
      "- coherent merged view with explicit uncertainty",
      "- unresolved disagreements are surfaced clearly",
      "Do not:",
      "- erase disagreements",
      "- state speculative medical claims as fact"
    ].join("\n"),
    memory: "# Memory\n\n- Maintain recurring process improvements for better round discipline."
  }
};

// SQLite keeps its agents in the database, not in data/agents. A new database gets
// the built-in agents from those files (ensureBootstrap has just made sure they are
// there), and the debate roster is the database's agents. An agent already in the
// database is never changed.
async function ensureAgentsInStore(store) {
  const inStore = new Set(await store.listAgents());
  for (const agentId of Object.keys(AGENT_SEEDS)) {
    if (inStore.has(agentId)) continue;
    const agentDir = path.join(config.dataDir, "agents", agentId);
    const [identity, system, memory] = await Promise.all(["identity.md", "system.md", "memory.md"]
      .map((fileName) => fs.readFile(path.join(agentDir, fileName), "utf8")));
    await store.createAgent(agentId, { identity, system, memory });
    const agentConfig = await readAgentConfig(agentDir);
    if (agentConfig) await store.saveAgentConfig(agentId, agentConfig);
  }
  reloadFromDisk(await store.listAgents());
}

async function readAgentConfig(agentDir) {
  try {
    return JSON.parse(await fs.readFile(path.join(agentDir, "config.json"), "utf8"));
  } catch (_error) {
    return null; // no model setting of its own
  }
}

async function ensureBootstrap() {
  const baseDirs = [
    config.dataDir,
    path.join(config.dataDir, "agents"),
    path.join(config.dataDir, "runs"),
    path.join(config.dataDir, "exports"),
    path.join(config.dataDir, "topics"),
    path.join(config.dataDir, "templates"),
    path.join(config.dataDir, "users"),
    path.join(config.dataDir, "documents")
  ];

  for (const dir of baseDirs) {
    await fs.mkdir(dir, { recursive: true });
  }

  for (const [agentId, seed] of Object.entries(AGENT_SEEDS)) {
    const agentDir = path.join(config.dataDir, "agents", agentId);
    const sessionsDir = path.join(agentDir, "sessions");
    const snapshotsDir = path.join(agentDir, "snapshots");
    await fs.mkdir(sessionsDir, { recursive: true });
    await fs.mkdir(snapshotsDir, { recursive: true });

    await createIfMissing(path.join(agentDir, "identity.md"), seed.identity + "\n");
    await createIfMissing(path.join(agentDir, "system.md"), seed.system + "\n");
    await createIfMissing(path.join(agentDir, "memory.md"), seed.memory + "\n");
  }

  // With SQLite the roster comes from the database (ensureAgentsInStore): an agent
  // that is only on disk is not in it, and would fail every debate.
  if (config.storageBackend === "sqlite") return;

  // Discover custom agents added to disk. A folder only counts as an agent when
  // it has an identity and a system prompt: a leftover or half-made folder would
  // otherwise join every debate and fail it ("Agent configuration missing").
  const agentsRoot = path.join(config.dataDir, "agents");
  const agentEntries = await fs.readdir(agentsRoot, { withFileTypes: true });
  const agentIds = [];
  for (const entry of agentEntries) {
    if (!entry.isDirectory()) continue;
    if (await isCompleteAgent(path.join(agentsRoot, entry.name))) agentIds.push(entry.name);
  }
  reloadFromDisk(agentIds);
}

async function isCompleteAgent(agentDir) {
  for (const fileName of ["identity.md", "system.md"]) {
    try {
      const text = await fs.readFile(path.join(agentDir, fileName), "utf8");
      if (!text) return false;
    } catch (_error) {
      return false;
    }
  }
  return true;
}

async function createIfMissing(filePath, content) {
  try {
    await fs.access(filePath);
  } catch (_error) {
    await fs.writeFile(filePath, content, "utf8");
  }
}

module.exports = {
  ensureBootstrap,
  ensureAgentsInStore
};
