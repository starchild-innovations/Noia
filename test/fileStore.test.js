const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

// Override config.dataDir before loading FileStore
let tmpDir;
let store;

async function createTempStore() {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "noia-test-"));
  // Create required subdirectories
  await fs.mkdir(path.join(tmpDir, "runs"), { recursive: true });
  await fs.mkdir(path.join(tmpDir, "agents"), { recursive: true });
  await fs.mkdir(path.join(tmpDir, "exports"), { recursive: true });

  // Load FileStore with temp dir
  const { FileStore } = require("../src/storage/fileStore");
  return new FileStore(tmpDir);
}

async function cleanupTemp() {
  if (tmpDir) {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

describe("FileStore", () => {
  beforeEach(async () => {
    store = await createTempStore();
  });

  afterEach(async () => {
    await cleanupTemp();
  });

  it("createRunRecord returns valid structure", async () => {
    const run = await store.createRunRecord({
      topic: "test topic",
      title: "Test",
      rounds: 3,
      settings: {}
    });
    assert.ok(run.id.startsWith("run-"));
    assert.equal(run.topic, "test topic");
    assert.equal(run.rounds, 3);
    assert.deepEqual(run.roundMessages, []);
  });

  it("saveRun and loadRun round-trip", async () => {
    const run = await store.createRunRecord({ topic: "test", title: "T", rounds: 2, settings: {} });
    run.metadata = { status: "completed" };
    await store.saveRun(run);

    const loaded = await store.loadRun(run.id);
    assert.equal(loaded.id, run.id);
    assert.equal(loaded.metadata.status, "completed");
  });

  it("loadRun throws 404 for missing run", async () => {
    await assert.rejects(() => store.loadRun("nonexistent-run"), (err) => {
      assert.equal(err.statusCode, 404);
      return true;
    });
  });

  it("listRuns returns saved runs sorted by date", async () => {
    const run1 = await store.createRunRecord({ topic: "first", title: "A", rounds: 2, settings: {} });
    run1.metadata = { status: "completed" };
    await store.saveRun(run1);
    // Two runs created in the same millisecond would tie on date.
    await new Promise((r) => setTimeout(r, 15));

    const run2 = await store.createRunRecord({ topic: "second", title: "B", rounds: 2, settings: {} });
    run2.metadata = { status: "running" };
    await store.saveRun(run2);

    const result = await store.listRuns();
    assert.equal(result.runs.length, 2);
    assert.equal(result.total, 2);
    // Most recent first
    assert.equal(result.runs[0].topic, "second");
  });

  it("listRuns uses cache on second call", async () => {
    const run = await store.createRunRecord({ topic: "cached", title: "C", rounds: 2, settings: {} });
    run.metadata = { status: "completed" };
    await store.saveRun(run);

    const first = await store.listRuns();
    const second = await store.listRuns();
    assert.equal(first.runs.length, second.runs.length);
  });

  it("saveRun creates .meta.json alongside run file", async () => {
    const run = await store.createRunRecord({ topic: "meta test", title: "M", rounds: 2, settings: {} });
    run.metadata = { status: "running" };
    await store.saveRun(run);

    const meta = await store.readJson(store.runMetaPath(run.id));
    assert.equal(meta.id, run.id);
    assert.equal(meta.status, "running");
    assert.equal(meta.title, "M");
  });

  it("listRuns returns paginated results", async () => {
    for (let i = 0; i < 5; i++) {
      const run = await store.createRunRecord({ topic: `topic ${i}`, title: `T${i}`, rounds: 2, settings: {} });
      run.metadata = { status: "completed" };
      await store.saveRun(run);
    }

    const page1 = await store.listRuns({ page: 1, limit: 2 });
    assert.equal(page1.runs.length, 2);
    assert.equal(page1.total, 5);
    assert.equal(page1.page, 1);

    const page3 = await store.listRuns({ page: 3, limit: 2 });
    assert.equal(page3.runs.length, 1);
  });

  it("recoverStaleRuns marks running runs as interrupted", async () => {
    const run = await store.createRunRecord({ topic: "stale", title: "S", rounds: 2, settings: {} });
    run.metadata = { status: "running" };
    await store.saveRun(run);

    const recovered = await store.recoverStaleRuns();
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0], run.id);

    const loaded = await store.loadRun(run.id);
    assert.equal(loaded.metadata.status, "interrupted");

    const meta = await store.readJson(store.runMetaPath(run.id));
    assert.equal(meta.status, "interrupted");
  });

  it("migrateMetaFiles creates meta for existing runs", async () => {
    const runId = "run-legacy-test";
    const run = { id: runId, title: "Legacy", topic: "old", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), metadata: { status: "completed" }, roundMessages: [], rounds: 2 };
    await store.writeJson(store.runPath(runId), run);

    await store.migrateMetaFiles();

    const meta = await store.readJson(store.runMetaPath(runId));
    assert.equal(meta.id, runId);
    assert.equal(meta.status, "completed");
  });

  it("readText returns fallback for missing file", async () => {
    const result = await store.readText(path.join(tmpDir, "missing.txt"), "default");
    assert.equal(result, "default");
  });

  it("writeText and readText round-trip", async () => {
    const filePath = path.join(tmpDir, "test.txt");
    await store.writeText(filePath, "hello");
    const result = await store.readText(filePath);
    assert.equal(result, "hello");
  });

  it("writeJson and readJson round-trip", async () => {
    const filePath = path.join(tmpDir, "test.json");
    await store.writeJson(filePath, { key: "value" });
    const result = await store.readJson(filePath);
    assert.deepEqual(result, { key: "value" });
  });
});

describe("FileStore.deleteAgent", () => {
  const fsp = require("node:fs/promises");
  const osMod = require("node:os");
  const pathMod = require("node:path");
  const { FileStore } = require("../src/storage/fileStore");
  let dir;
  let fileStore;

  beforeEach(async () => {
    dir = await fsp.mkdtemp(pathMod.join(osMod.tmpdir(), "noia-delagent-"));
    await fsp.mkdir(pathMod.join(dir, "agents"), { recursive: true });
    fileStore = new FileStore(dir);
  });

  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it("removes the agent's folder with everything in it", async () => {
    await fileStore.createAgent("custom-one", { identity: "# One\n", system: "You are one.\n", memory: "# Memory\n" });
    await fileStore.saveAgentConfig("custom-one", { model: "gpt-4.1" });
    await fileStore.appendAgentSessionEntry("custom-one", "run-1", { round: 1 });
    await fileStore.createAgent("custom-two", { identity: "# Two\n", system: "You are two.\n" });

    await fileStore.deleteAgent("custom-one");
    assert.deepEqual(await fileStore.listAgents(), ["custom-two"]);
  });

  it("refuses names that are not a plain folder inside agents/", async () => {
    await fileStore.createAgent("keep-me", { identity: "# Keep\n", system: "Keep.\n" });
    for (const bad of [".", "..", "", "a/b", "..\\x", "keep-me/..", ".hidden"]) {
      await assert.rejects(() => fileStore.deleteAgent(bad), (err) => err.statusCode === 400, `accepted ${JSON.stringify(bad)}`);
    }
    assert.deepEqual(await fileStore.listAgents(), ["keep-me"]);
    await fsp.access(pathMod.join(dir, "agents", "keep-me", "identity.md"));
  });

  it("deleting an agent that is not there is not an error", async () => {
    await fileStore.deleteAgent("never-existed");
  });
});

describe("FileStore writes", () => {
  let dir;
  let store;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "noia-writes-"));
    const { FileStore } = require("../src/storage/fileStore");
    store = new FileStore(dir);
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("a run read while it is being saved is always whole", async () => {
    const run = { id: "run-busy", topic: "t", createdAt: "2026-01-01T00:00:00.000Z", metadata: { status: "running" }, text: "x".repeat(300000) };
    await store.saveRun(run);
    let saving = true;
    const writer = (async () => {
      for (let i = 0; i < 40; i += 1) await store.saveRun(run);
      saving = false;
    })();
    const readers = Array.from({ length: 4 }, async () => {
      let reads = 0;
      while (saving) {
        assert.equal((await store.loadRun("run-busy")).text.length, 300000);
        reads += 1;
      }
      return reads;
    });
    await writer;
    assert.ok((await Promise.all(readers)).every((reads) => reads > 0));
    // No temporary file is left behind.
    assert.deepEqual((await fs.readdir(path.join(dir, "runs"))).sort(), ["run-busy.json", "run-busy.meta.json"]);
  });

  it("a write that fails leaves the old file as it was, and no temporary file", async () => {
    const file = path.join(dir, "note.txt");
    await store.writeText(file, "old");
    await assert.rejects(store.writeText(file, Symbol("not text")));
    assert.equal(await store.readText(file), "old");
    assert.deepEqual(await fs.readdir(dir), ["note.txt"]);
  });

  it("notes changed at the same moment are all kept", async () => {
    await Promise.all(Array.from({ length: 10 }, (_, i) =>
      store.updateAnnotations("run-1", (data) => ({ ...data, annotations: [...data.annotations, { id: `ann-${i}` }] }))));
    assert.equal((await store.loadAnnotations("run-1")).annotations.length, 10);
    assert.equal(await store.updateAnnotations("run-1", () => null), false);
  });

  it("finds runs by title, topic or ID among one user's own, and does not write a deleted run again", async () => {
    await fs.mkdir(path.join(dir, "agents"), { recursive: true });
    for (let i = 0; i < 60; i += 1) {
      await store.saveRun({ id: `run-${i}`, title: `\u00c9tude ${i}`, topic: i === 3 ? "100% Batteries_x" : "t", userId: i % 2 ? "u1" : "u2", createdAt: new Date(2026, 0, 1, 0, i).toISOString(), metadata: { status: "completed" } });
    }
    const find = async (query, more = {}) => { const r = await store.listRuns({ query, ...more }); return [r.total, r.runs.length]; };
    assert.deepEqual(await find("\u00e9tude"), [60, 50]);
    assert.deepEqual(await find("\u00e9tude", { userId: "u1" }), [30, 30]);
    assert.deepEqual(await find("0% bAtteries_"), [1, 1]);
    assert.deepEqual(await find("RUN-59"), [1, 1]);
    assert.deepEqual(await find("run-3", { userId: "u2" }), [5, 5]);
    assert.deepEqual((await store.listRuns({ query: "\u00e9tude", page: 2 })).runs.length, 10);

    const run = await store.loadRun("run-3");
    assert.equal(await store.saveRun(run, { onlyIfStored: true }), true);
    await store.deleteRun("run-3");
    assert.equal(await store.saveRun(run, { onlyIfStored: true }), false);
    await assert.rejects(store.loadRun("run-3"), /Run not found/);
  });
});
