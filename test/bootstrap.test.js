const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

describe("ensureBootstrap", () => {
  let tmpDir;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "noia-bootstrap-"));
    require("../src/config").config.dataDir = tmpDir;
  });

  after(async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("registers complete custom agents and ignores half-made folders", async () => {
    const agents = path.join(tmpDir, "agents");
    // A real custom agent.
    await fs.mkdir(path.join(agents, "custom-ok"), { recursive: true });
    await fs.writeFile(path.join(agents, "custom-ok", "identity.md"), "# Custom\n");
    await fs.writeFile(path.join(agents, "custom-ok", "system.md"), "You are custom.\n");
    // What a config write to an unknown agent used to leave behind.
    await fs.mkdir(path.join(agents, "ghost2"), { recursive: true });
    await fs.writeFile(path.join(agents, "ghost2", "config.json"), "{\"model\":\"x\"}");
    // An empty folder, and one with only an identity.
    await fs.mkdir(path.join(agents, "empty"), { recursive: true });
    await fs.mkdir(path.join(agents, "half"), { recursive: true });
    await fs.writeFile(path.join(agents, "half", "identity.md"), "# Half\n");

    const { ensureBootstrap } = require("../src/storage/bootstrap");
    const { getScientistAgentIds, getAgent } = require("../src/agents/registry");
    await ensureBootstrap();

    const ids = getScientistAgentIds().sort();
    assert.deepEqual(ids, ["custom-ok", "innovation-strategist", "research-synthesizer", "skeptical-reviewer"]);
    assert.equal(getAgent("ghost2"), null);
    assert.equal(getAgent("custom-ok").name, "Custom Ok");
    // The four built-in agents are seeded.
    await fs.access(path.join(agents, "coordinator", "system.md"));
  });
});

describe("registry.removeAgent", () => {
  it("removes the agent from the roster the API returns", () => {
    const { AGENTS, addAgent, removeAgent, getAgent } = require("../src/agents/registry");
    addAgent({ id: "temp-agent", name: "Temp Agent", shortName: "Temp", purpose: "x", color: "c" });
    assert.ok(AGENTS.some((a) => a.id === "temp-agent"));
    removeAgent("temp-agent");
    assert.equal(getAgent("temp-agent"), null);
    assert.ok(!AGENTS.some((a) => a.id === "temp-agent"), "the exported roster still lists it");
    addAgent({ id: "temp-two", name: "Temp Two", shortName: "Two", purpose: "x", color: "c" });
    assert.ok(AGENTS.some((a) => a.id === "temp-two"), "the exported roster lost track of new agents");
    removeAgent("temp-two");
  });
});
