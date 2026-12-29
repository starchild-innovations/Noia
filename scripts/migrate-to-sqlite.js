#!/usr/bin/env node
/**
 * Copies Noia's data from files (data/) into its SQLite database.
 *
 * Usage (stop Noia first):
 *   node scripts/migrate-to-sqlite.js [--db path/to/noia.db]
 *
 * Copies runs with their notes, agents with their model setting, session logs,
 * snapshots and recall index, templates with their owner and sharing, users and
 * documents. The files are only read, never changed.
 *
 * It only adds. Anything the database already holds is left as it is, and
 * something copied once is not copied again, even if it has since been deleted in
 * Noia. So it is safe to run more than once: a second run adds only what is new in
 * the files. All of it is saved, or, if something goes wrong, none of it.
 */

const fs = require("fs/promises");
const path = require("path");
const { createHash } = require("crypto");
const { config } = require("../src/config");

async function listDir(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function readTextIfThere(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

async function migrate({ dataDir = config.dataDir, dbPath = config.sqlitePath || path.join(config.dataDir, "noia.db"), log = console.log } = {}) {
  const { SqliteStore } = require("../src/storage").loadSqliteStore();
  const store = new SqliteStore(dbPath);
  const { db } = store;
  const counts = { runs: 0, notes: 0, agents: 0, sessions: 0, snapshots: 0, templates: 0, users: 0, documents: 0 };
  const skipped = []; // files that could not be copied, with the reason
  const kept = []; // agents the database already had

  // A file that is not readable JSON is named at the end instead of dropped quietly.
  async function readJson(filePath) {
    const text = await readTextIfThere(filePath);
    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch (_error) {
      skipped.push(`${path.relative(dataDir, filePath)}: not valid JSON`);
      return null;
    }
  }

  async function jsonFiles(dir) {
    const found = [];
    for (const entry of await listDir(dir)) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const data = await readJson(path.join(dir, entry.name));
      if (data) found.push({ name: path.relative(dataDir, path.join(dir, entry.name)), data });
    }
    return found;
  }

  try {
    // What this script has copied before, so that a second run leaves it alone.
    db.exec("CREATE TABLE IF NOT EXISTS migrated_items (kind TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(kind, id))");
    db.exec("BEGIN IMMEDIATE");
    const remember = db.prepare("INSERT OR IGNORE INTO migrated_items (kind, id) VALUES (?, ?)");
    // True the first time an item is seen, false when an earlier migration had it.
    const firstTime = (kind, id) => remember.run(kind, String(id)).changes > 0;
    const inDb = (sql, ...params) => Boolean(db.prepare(sql).get(...params));

    // ── Runs and their notes ──
    const runsDir = path.join(dataDir, "runs");
    for (const entry of await listDir(runsDir)) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      if (entry.name.endsWith(".meta.json") || entry.name.endsWith(".annotations.json")) continue;
      const run = await readJson(path.join(runsDir, entry.name));
      if (!run || !run.id) continue;
      if (firstTime("run", run.id) && !inDb("SELECT 1 FROM runs WHERE id = ?", run.id)) {
        // Not store.saveRun(): that would stamp every run as changed today.
        const createdAt = run.createdAt || new Date().toISOString();
        db.prepare(`INSERT INTO runs (id, title, topic, status, user_id, branched_from, created_at, updated_at, data)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          run.id, run.title || null, run.topic || "", (run.metadata && run.metadata.status) || "unknown",
          run.userId || null, run.branchedFrom ? JSON.stringify(run.branchedFrom) : null,
          createdAt, run.updatedAt || createdAt, JSON.stringify(run)
        );
        counts.runs += 1;
      }
      if (!inDb("SELECT 1 FROM runs WHERE id = ?", run.id)) continue; // deleted in Noia since
      const notes = await readJson(path.join(runsDir, `${run.id}.annotations.json`));
      const stored = await store.loadAnnotations(run.id);
      const have = new Set(stored.annotations.map((a) => a.id));
      const added = ((notes && notes.annotations) || [])
        .filter((note) => note && note.id && firstTime("note", `${run.id}/${note.id}`) && !have.has(note.id));
      if (added.length > 0) {
        await store.saveAnnotations(run.id, { ...stored, annotations: [...added, ...stored.annotations] });
        counts.notes += added.length;
      }
    }

    // ── Agents ──
    for (const entry of await listDir(path.join(dataDir, "agents"))) {
      if (!entry.isDirectory()) continue;
      const agentId = entry.name;
      const agentDir = path.join(dataDir, "agents", agentId);
      const identity = await readTextIfThere(path.join(agentDir, "identity.md"));
      const system = await readTextIfThere(path.join(agentDir, "system.md"));
      if (!identity || !system) {
        skipped.push(`agents/${agentId}: not a complete agent (it needs identity.md and system.md)`);
        continue;
      }
      if (firstTime("agent", agentId)) {
        if (inDb("SELECT 1 FROM agents WHERE id = ?", agentId)) {
          const memory = await readTextIfThere(path.join(agentDir, "memory.md"));
          if (memory !== await store.readAgentMemory(agentId)) kept.push(agentId);
        } else {
          await store.createAgent(agentId, { identity, system, memory: await readTextIfThere(path.join(agentDir, "memory.md")) });
          const agentConfig = await readJson(path.join(agentDir, "config.json"));
          if (agentConfig) await store.saveAgentConfig(agentId, agentConfig);
          const index = await readJson(path.join(agentDir, "memory_embeddings.json"));
          if (index) await store.saveMemoryEmbeddings(agentId, index);
          counts.agents += 1;
        }
      }
      if (!inDb("SELECT 1 FROM agents WHERE id = ?", agentId)) continue; // deleted in Noia since

      for (const { data: session } of await jsonFiles(path.join(agentDir, "sessions"))) {
        if (!session.runId || !firstTime("session", `${agentId}/${session.runId}`)) continue;
        if (inDb("SELECT 1 FROM agent_sessions WHERE agent_id = ? AND run_id = ?", agentId, session.runId)) continue;
        db.prepare("INSERT INTO agent_sessions (agent_id, run_id, data, updated_at) VALUES (?, ?, ?, ?)")
          .run(agentId, session.runId, JSON.stringify(session), session.updatedAt || null);
        counts.sessions += 1;
      }

      for (const { data: snapshot } of await jsonFiles(path.join(agentDir, "snapshots"))) {
        if (!snapshot.id || !firstTime("snapshot", `${agentId}/${snapshot.id}`)) continue;
        const row = db.prepare("SELECT agent_id FROM snapshots WHERE id = ?").get(snapshot.id);
        if (row && row.agent_id === agentId) continue;
        // Two agents' snapshots saved in the same instant share an ID, which the
        // database does not allow: the second one gets the agent's name added.
        const id = row ? `${snapshot.id}-${agentId}` : snapshot.id;
        await store.saveSnapshot(agentId, { ...snapshot, id, createdAt: snapshot.createdAt || new Date().toISOString() });
        counts.snapshots += 1;
      }
    }

    // ── Templates ──
    for (const { data: tmpl } of await jsonFiles(path.join(dataDir, "templates"))) {
      if (!tmpl.id || !firstTime("template", tmpl.id)) continue;
      if (inDb("SELECT 1 FROM templates WHERE id = ?", tmpl.id)) continue;
      db.prepare("INSERT INTO templates (id, name, user_id, shared, data, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(tmpl.id, tmpl.name || "Untitled", tmpl.userId || null, tmpl.shared ? 1 : 0,
          JSON.stringify(tmpl), tmpl.createdAt || new Date().toISOString());
      counts.templates += 1;
    }
    // Up to v0.1.21 this script left out whose a template was, so every user could
    // see it. The template's own data still says: put the owner back.
    for (const row of db.prepare("SELECT id, data FROM templates WHERE user_id IS NULL").all()) {
      const tmpl = JSON.parse(row.data);
      if (tmpl.userId) {
        db.prepare("UPDATE templates SET user_id = ?, shared = ? WHERE id = ?").run(tmpl.userId, tmpl.shared ? 1 : 0, row.id);
      }
    }

    // ── Users ──
    for (const { name, data: user } of await jsonFiles(path.join(dataDir, "users"))) {
      if (!user.id) continue;
      // The files hold a hash of the key; very old ones hold the key itself.
      const keyHash = user.apiKeyHash || (user.apiKey ? createHash("sha256").update(user.apiKey).digest("hex") : null);
      if (!keyHash) {
        skipped.push(`${name}: it has no API key`);
        continue;
      }
      if (!firstTime("user", user.id) || inDb("SELECT 1 FROM users WHERE id = ?", user.id)) continue;
      if (inDb("SELECT 1 FROM users WHERE api_key = ?", keyHash)) {
        skipped.push(`${name}: another user in the database has the same API key`);
        continue;
      }
      db.prepare("INSERT INTO users (id, name, api_key, created_at) VALUES (?, ?, ?, ?)")
        .run(user.id, user.name || "User", keyHash, user.createdAt || new Date().toISOString());
      counts.users += 1;
    }

    // ── Documents ──
    for (const { data: doc } of await jsonFiles(path.join(dataDir, "documents"))) {
      if (!doc.id || !firstTime("document", doc.id)) continue;
      if (inDb("SELECT 1 FROM documents WHERE id = ?", doc.id)) continue;
      await store.saveDocument(doc.id, doc);
      counts.documents += 1;
    }

    db.exec("COMMIT");
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    store.close();
  }

  log(`Copied from ${dataDir} to ${dbPath}:`);
  for (const [what, count] of Object.entries(counts)) log(`  ${what}: ${count}`);
  if (kept.length > 0) {
    log(`Kept the database's own version of these agents (their memory differs from the files): ${kept.join(", ")}`);
  }
  if (skipped.length > 0) {
    log("Not copied:");
    for (const line of skipped) log(`  ${line}`);
  }
  return { counts, skipped, kept };
}

if (require.main === module) {
  const at = process.argv.indexOf("--db");
  const dbPath = at >= 0 ? process.argv[at + 1] : undefined;
  if (at >= 0 && !dbPath) {
    console.error("--db needs the path of the database file.");
    process.exit(1);
  }
  migrate({ dbPath }).then(
    () => console.log("\nMigration complete."),
    (error) => {
      console.error(`Migration failed, and nothing was copied: ${error.message}`);
      process.exit(1);
    }
  );
}

module.exports = { migrate };
