// scripts/migrate-to-sqlite.js: everything in the files reaches the database, and
// nothing already in the database is lost, changed or doubled.
const { describe, it, before, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const T = "2026-01-02T03:04:05.000Z";
let migrate;
let SqliteStore;
let dataDir;
let dbPath;
let store;

const run = (options = {}) => migrate({ dataDir, dbPath, log: () => {}, ...options });
async function write(rel, content) {
  const file = path.join(dataDir, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
}
// Opens the database for looking at it; closed after the test.
function open() {
  store = new SqliteStore(dbPath);
  return store;
}
function close() {
  if (store) store.close();
  store = null;
}

async function writeSampleData() {
  await write("runs/run-1.json", { id: "run-1", topic: "Topic", title: "One", createdAt: T, updatedAt: T, userId: "user-a", roundMessages: [], metadata: { status: "completed" } });
  await write("runs/run-1.meta.json", { id: "run-1", status: "completed" });
  await write("runs/run-1.annotations.json", { runId: "run-1", annotations: [{ id: "ann-1", round: 1, text: "First note" }, { id: "ann-2", round: 2, text: "Second note" }] });
  await write("agents/stats-expert/identity.md", "# Stats Expert\n");
  await write("agents/stats-expert/system.md", "You check statistics.\n");
  await write("agents/stats-expert/memory.md", "# Memory\n\n- Learned from files.\n");
  await write("agents/stats-expert/config.json", { model: "gpt-4.1" });
  await write("agents/stats-expert/sessions/run-1.json", { runId: "run-1", agentId: "stats-expert", createdAt: T, updatedAt: T, entries: [{ round: 1 }, { round: 2 }] });
  await write("agents/stats-expert/snapshots/snap-1.json", { id: "snap-1", agentId: "stats-expert", createdAt: T, memory: "old stats" });
  await write("agents/coordinator/identity.md", "# Coordinator\n");
  await write("agents/coordinator/system.md", "You coordinate.\n");
  await write("agents/coordinator/snapshots/snap-1.json", { id: "snap-1", agentId: "coordinator", createdAt: T, memory: "old coordinator" });
  await write("templates/tmpl-p.json", { id: "tmpl-p", name: "Private", topic: "x", userId: "user-a", createdAt: T });
  await write("templates/tmpl-s.json", { id: "tmpl-s", name: "Shared", topic: "x", userId: "user-a", shared: true, createdAt: T });
  await write("users/user-a.json", { id: "user-a", name: "Ann", apiKeyHash: createHash("sha256").update("noia-key-a").digest("hex"), createdAt: T });
  await write("users/user-b.json", { id: "user-b", name: "Old", apiKey: "noia-key-b", createdAt: T });
  await write("documents/doc-1.json", { id: "doc-1", title: "Paper", userId: "user-a", chunks: [], createdAt: T });
}

describe("Migrating from files to SQLite", () => {
  before(() => {
    ({ migrate } = require("../scripts/migrate-to-sqlite.js"));
    ({ SqliteStore } = require("../src/storage/sqliteStore"));
  });

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "noia-migrate-"));
    dbPath = path.join(dataDir, "noia.db");
    await writeSampleData();
  });

  afterEach(async () => {
    close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it("copies everything, with owners, sharing, notes and dates", async () => {
    const { counts, skipped } = await run();
    assert.deepEqual(counts, { runs: 1, notes: 2, agents: 2, sessions: 1, snapshots: 2, templates: 2, users: 2, documents: 1 });
    assert.deepEqual(skipped, []);

    const db = open();
    const saved = (await db.listRuns({ userId: "user-a" })).runs[0];
    assert.equal(saved.id, "run-1");
    assert.equal(saved.updatedAt, T);
    assert.deepEqual((await db.loadAnnotations("run-1")).annotations.map((a) => a.text), ["First note", "Second note"]);

    const agent = await db.loadAgent("stats-expert");
    assert.match(agent.memory, /Learned from files/);
    assert.deepEqual(agent.config, { model: "gpt-4.1" });
    // Two agents' snapshots with one ID both survive.
    assert.equal((await db.getSnapshot("stats-expert", (await db.listSnapshotsMeta("stats-expert"))[0].id)).memory, "old stats");
    assert.equal((await db.getSnapshot("coordinator", (await db.listSnapshotsMeta("coordinator"))[0].id)).memory, "old coordinator");

    // Another user sees the shared template, not the private one.
    assert.deepEqual((await db.listTemplates({ userId: "user-b" })).map((t) => t.name), ["Shared"]);
    assert.equal((await db.listTemplates({ userId: "user-a" })).length, 2);

    const users = await db.listUsers();
    const hash = (key) => createHash("sha256").update(key).digest("hex");
    assert.deepEqual(users.map((u) => u.apiKeyHash).sort(), [hash("noia-key-a"), hash("noia-key-b")].sort());
    assert.equal((await db.listDocuments({ userId: "user-a" }))[0].title, "Paper");
    assert.equal((await db.listDocuments({ userId: "user-b" })).length, 0);
  });

  it("a second run adds only what is new, and does not bring back what was deleted", async () => {
    await run();
    let db = open();
    await db.writeAgentMemory("stats-expert", "# Memory\n\n- Learned under SQLite.\n");
    await db.saveAnnotations("run-1", { runId: "run-1", annotations: [{ id: "ann-2", text: "Second note" }, { id: "ann-9", text: "Added in SQLite" }] });
    await db.deleteUser("user-b");
    await db.deleteTemplate("tmpl-s");
    close();
    await write("templates/tmpl-new.json", { id: "tmpl-new", name: "New", createdAt: T });

    const { counts } = await run();
    assert.deepEqual(counts, { runs: 0, notes: 0, agents: 0, sessions: 0, snapshots: 0, templates: 1, users: 0, documents: 0 });
    db = open();
    assert.match(await db.readAgentMemory("stats-expert"), /Learned under SQLite/);
    assert.deepEqual((await db.loadAnnotations("run-1")).annotations.map((a) => a.id), ["ann-2", "ann-9"]);
    assert.deepEqual((await db.listUsers()).map((u) => u.id), ["user-a"]);
    const session = db.db.prepare("SELECT data FROM agent_sessions WHERE agent_id = 'stats-expert'").get();
    assert.equal(JSON.parse(session.data).entries.length, 2);
    assert.equal((await db.listSnapshotsMeta("coordinator")).length, 1);
  });

  it("keeps an agent the database already has, and says so", async () => {
    await open().createAgent("stats-expert", { identity: "# DB", system: "DB", memory: "DB memory" });
    close();
    const lines = [];
    const { kept } = await run({ log: (line) => lines.push(line) });
    assert.deepEqual(kept, ["stats-expert"]);
    assert.ok(lines.some((line) => /Kept the database's own version.*stats-expert/.test(line)));
    assert.equal((await open().loadAgent("stats-expert")).memory, "DB memory");
  });

  it("gives a template back its owner when the old script dropped it", async () => {
    open().db.prepare("INSERT INTO templates (id, name, data, created_at) VALUES (?, ?, ?, ?)")
      .run("tmpl-p", "Private", JSON.stringify({ id: "tmpl-p", name: "Private", userId: "user-a" }), T);
    assert.equal((await store.listTemplates({ userId: "user-b" })).length, 1);
    close();
    await run();
    assert.deepEqual((await open().listTemplates({ userId: "user-b" })).map((t) => t.name), ["Shared"]);
  });

  it("names the files it could not copy", async () => {
    await write("documents/doc-bad.json", "{ broken");
    await write("agents/half/identity.md", "# Half\n");
    const { skipped } = await run();
    assert.equal(skipped.length, 2);
    assert.ok(skipped.some((line) => line.includes("doc-bad.json: not valid JSON")));
    assert.ok(skipped.some((line) => line.startsWith("agents/half: not a complete agent")));
  });

  it("copies nothing at all when it fails part-way", async () => {
    // A snapshot with a value the database cannot store.
    await write("agents/stats-expert/snapshots/snap-2.json", { id: "snap-2", label: { not: "text" }, createdAt: T });
    await assert.rejects(run());
    assert.equal((await open().listRuns()).total, 0);
    assert.deepEqual(await store.listAgents(), []);
    close();
    await fs.rm(path.join(dataDir, "agents/stats-expert/snapshots/snap-2.json"));
    assert.equal((await run()).counts.runs, 1);
  });
});
