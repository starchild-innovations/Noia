const fs = require("fs/promises");
const path = require("path");
const { randomUUID, createHash } = require("crypto");
const { config } = require("../config");
const { AppError } = require("../utils/errors");

// Windows refuses a read or a rename for a moment while another one is using the
// same file (a virus scanner does this too). These pass, so they are tried again.
const BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const BUSY_TRIES = 12;

async function retryWhileBusy(action) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      if (!BUSY_CODES.has(error.code) || attempt >= BUSY_TRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(5 * attempt, 40)));
    }
  }
}

class FileStore {
  constructor(baseDir = config.dataDir) {
    this.baseDir = baseDir;
    this.runsDir = path.join(this.baseDir, "runs");
    this.agentsDir = path.join(this.baseDir, "agents");
    this.exportsDir = path.join(this.baseDir, "exports");
    this.topicsDir = path.join(this.baseDir, "topics");
    this.templatesDir = path.join(this.baseDir, "templates");
    this.usersDir = path.join(this.baseDir, "users");
    this.documentsDir = path.join(this.baseDir, "documents");
    this._runIndexCache = null;
    this._runIndexDirty = true;
    this._locks = new Map();
    this._replacing = new Map(); // file path -> the rename that is putting a new version in place
  }

  /** Serialize writes to the same file path to prevent race conditions. */
  async _withLock(key, fn) {
    const prev = this._locks.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    this._locks.set(key, next);
    try {
      return await next;
    } finally {
      if (this._locks.get(key) === next) this._locks.delete(key);
    }
  }

  async readText(filePath, fallback = "") {
    // Windows does not replace a file that is being read, so a new read waits for
    // the rename; otherwise steady polling could keep a save from ever landing.
    while (this._replacing.has(filePath)) await this._replacing.get(filePath);
    try {
      return await retryWhileBusy(() => fs.readFile(filePath, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") {
        return fallback;
      }
      throw new AppError(`Failed reading file: ${filePath}`, 500, { code: error.code });
    }
  }

  /**
   * Writes the whole text to a temporary file beside the real one, then renames
   * it into place: a reader gets the old text or the new, never part of one, and
   * a crash part-way leaves the old file as it was.
   */
  async writeText(filePath, content) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await fs.writeFile(tmpPath, content, "utf8");
      const rename = retryWhileBusy(() => fs.rename(tmpPath, filePath));
      const settled = rename.then(() => {}, () => {});
      this._replacing.set(filePath, settled);
      try {
        await rename;
      } finally {
        if (this._replacing.get(filePath) === settled) this._replacing.delete(filePath);
      }
    } catch (error) {
      await fs.unlink(tmpPath).catch(() => {});
      throw error;
    }
  }

  async readJson(filePath, fallback = null) {
    const raw = await this.readText(filePath, "");
    if (!raw.trim()) {
      return fallback;
    }

    try {
      return JSON.parse(raw);
    } catch (error) {
      throw new AppError(`Invalid JSON in file: ${filePath}`, 500, { message: error.message });
    }
  }

  async writeJson(filePath, data) {
    await this.writeText(filePath, JSON.stringify(data, null, 2));
  }

  runPath(runId) {
    return path.join(this.runsDir, `${runId}.json`);
  }

  runMetaPath(runId) {
    return path.join(this.runsDir, `${runId}.meta.json`);
  }

  async createRunRecord({ topic, title, rounds, settings, userId }) {
    const runId = `run-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();

    const record = {
      id: runId,
      title,
      topic,
      createdAt: now,
      updatedAt: now,
      settings,
      rounds,
      roundMessages: [],
      finalReport: "",
      metadata: {
        status: "running"
      }
    };
    if (userId) record.userId = userId;
    return record;
  }

  /**
   * With `onlyIfStored`, a run that is no longer there (it was deleted) is not
   * written again. Resolves to false then, otherwise to true.
   */
  async saveRun(run, { onlyIfStored = false } = {}) {
    return this._withLock(`run:${run.id}`, async () => {
      if (onlyIfStored && !(await this.readText(this.runPath(run.id)))) return false;
      run.updatedAt = new Date().toISOString();
      const meta = {
        id: run.id,
        title: run.title,
        topic: run.topic,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        status: run.metadata && run.metadata.status ? run.metadata.status : "unknown"
      };
      if (run.branchedFrom) meta.branchedFrom = run.branchedFrom;
      if (run.userId) meta.userId = run.userId;
      if (run._researchSources && run._researchSources.length > 0) {
        meta.researchSourceCount = run._researchSources.length;
      }
      if (run.metadata && run.metadata.tokenUsage) meta.tokenUsage = run.metadata.tokenUsage;
      if (run.metadata && run.metadata.modelUsage) meta.modelUsage = run.metadata.modelUsage;
      if (run.metadata && run.metadata.model) meta.model = run.metadata.model;
      if (run.metadata && run.metadata.cutOffs && run.metadata.cutOffs.length > 0) meta.cutOffCount = run.metadata.cutOffs.length;
      await Promise.all([
        this.writeJson(this.runPath(run.id), run),
        this.writeJson(this.runMetaPath(run.id), meta)
      ]);
      this._runIndexDirty = true;
      return true;
    });
  }

  async loadRun(runId) {
    const run = await this.readJson(this.runPath(runId), null);
    if (!run) {
      throw new AppError("Run not found.", 404);
    }
    return run;
  }

  /** Newest first. `query` keeps the runs with that text in their title, topic or ID. */
  async listRuns({ page = 1, limit = 50, userId, query = "" } = {}) {
    const wanted = query.toLowerCase();
    const onePage = (all) => {
      const filtered = all.filter((r) => (!userId || r.userId === userId)
        && (!wanted || [r.title, r.topic, r.id].some((text) => String(text || "").toLowerCase().includes(wanted))));
      const start = (page - 1) * limit;
      return { runs: filtered.slice(start, start + limit), total: filtered.length, page, limit };
    };
    if (!this._runIndexDirty && this._runIndexCache) return onePage(this._runIndexCache);

    const entries = await fs.readdir(this.runsDir, { withFileTypes: true });
    const runs = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".meta.json")) continue;
      const fullPath = path.join(this.runsDir, entry.name);
      try {
        const meta = await this.readJson(fullPath, null);
        if (meta && meta.id) runs.push(meta);
      } catch (_error) {
        // Skip malformed meta files
      }
    }

    runs.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    this._runIndexCache = runs;
    this._runIndexDirty = false;
    return onePage(runs);
  }

  agentPath(agentId, fileName) {
    return path.join(this.agentsDir, agentId, fileName);
  }

  async loadAgent(agentId) {
    const identity = await this.readText(this.agentPath(agentId, "identity.md"));
    const system = await this.readText(this.agentPath(agentId, "system.md"));
    const memory = await this.readText(this.agentPath(agentId, "memory.md"));
    const agentConfig = await this.readJson(this.agentPath(agentId, "config.json"), {});

    if (!identity || !system) {
      throw new AppError(`Agent configuration missing for ${agentId}`, 500);
    }

    return { agentId, identity, system, memory, config: agentConfig };
  }

  async loadAgentConfig(agentId) {
    return this.readJson(this.agentPath(agentId, "config.json"), {});
  }

  async saveAgentConfig(agentId, agentConfig) {
    await this.writeJson(this.agentPath(agentId, "config.json"), agentConfig);
  }

  async listAgents() {
    const entries = await fs.readdir(this.agentsDir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  }

  async readAgentMemory(agentId) {
    return this.readText(this.agentPath(agentId, "memory.md"));
  }

  async writeAgentMemory(agentId, content) {
    return this._withLock(`memory:${agentId}`, async () => {
      await this.writeText(this.agentPath(agentId, "memory.md"), content);
    });
  }

  /**
   * Changes an agent's memory based on what is stored at this moment: `change`
   * gets the current text and returns the new text, or null to leave it alone.
   * No other write can land in between. Returns true when something was written.
   */
  async updateAgentMemory(agentId, change) {
    return this._withLock(`memory:${agentId}`, async () => {
      // Checked first so a deleted agent's folder is not created again.
      if (!(await this.readText(this.agentPath(agentId, "identity.md")))) {
        throw new AppError(`Agent ${agentId} no longer exists.`, 404);
      }
      const next = change(await this.readText(this.agentPath(agentId, "memory.md")));
      if (typeof next !== "string") return false;
      await this.writeText(this.agentPath(agentId, "memory.md"), next);
      return true;
    });
  }

  async appendAgentSessionEntry(agentId, runId, entry) {
    return this._withLock(`session:${agentId}:${runId}`, async () => {
      const sessionPath = path.join(this.agentsDir, agentId, "sessions", `${runId}.json`);
      const existing = (await this.readJson(sessionPath, {
        runId,
        agentId,
        createdAt: new Date().toISOString(),
        entries: []
      })) || { runId, agentId, createdAt: new Date().toISOString(), entries: [] };

      existing.entries.push(entry);
      existing.updatedAt = new Date().toISOString();

      await this.writeJson(sessionPath, existing);
    });
  }

  async createAgent(agentId, { identity, system, memory }) {
    const agentDir = path.join(this.agentsDir, agentId);
    const sessionsDir = path.join(agentDir, "sessions");
    await fs.mkdir(sessionsDir, { recursive: true });
    await this.writeText(path.join(agentDir, "identity.md"), identity || `# ${agentId}\n`);
    await this.writeText(path.join(agentDir, "system.md"), system || "You are a custom agent.\n");
    await this.writeText(path.join(agentDir, "memory.md"), memory || "# Memory\n");
  }

  /**
   * Removes an agent's folder: identity, system prompt, memory, model setting,
   * session logs and snapshots. Runs it took part in keep their messages.
   * Only a plain folder name directly inside agents/ is accepted, so a crafted
   * name ("." or "..") can never point this at anything else.
   */
  async deleteAgent(agentId) {
    const name = String(agentId || "");
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) {
      throw new AppError("Invalid agent ID.", 400);
    }
    const agentDir = path.resolve(this.agentsDir, name);
    if (path.dirname(agentDir) !== path.resolve(this.agentsDir)) {
      throw new AppError("Invalid agent ID.", 400);
    }
    await fs.rm(agentDir, { recursive: true, force: true });
  }

  annotationsPath(runId) {
    return path.join(this.runsDir, `${runId}.annotations.json`);
  }

  async loadAnnotations(runId) {
    return this.readJson(this.annotationsPath(runId), { runId, annotations: [] });
  }

  async saveAnnotations(runId, data) {
    await this.writeJson(this.annotationsPath(runId), data);
  }

  /**
   * Changes a run's notes based on what is stored at this moment: `change` gets
   * the current { runId, annotations } and returns the new one, or null to leave
   * it alone. No other change can land in between. Returns true when written.
   */
  async updateAnnotations(runId, change) {
    return this._withLock(`annotations:${runId}`, async () => {
      const next = change(await this.loadAnnotations(runId));
      if (!next) return false;
      await this.saveAnnotations(runId, next);
      return true;
    });
  }

  async deleteAnnotationsForRun(runId) {
    await fs.unlink(this.annotationsPath(runId)).catch(() => {});
  }

  async deleteRun(runId) {
    // Not while the run is being saved: half of it would be left behind.
    await this._withLock(`run:${runId}`, async () => {
      await fs.unlink(this.runPath(runId)).catch(() => {});
      await fs.unlink(this.runMetaPath(runId)).catch(() => {});
    });
    await fs.unlink(path.join(this.exportsDir, `${runId}.md`)).catch(() => {});
    await this.deleteAnnotationsForRun(runId);

    const agentDirs = await this.listAgents();
    for (const agentId of agentDirs) {
      const sessionFile = path.join(this.agentsDir, agentId, "sessions", `${runId}.json`);
      await fs.unlink(sessionFile).catch(() => {});
    }

    this._runIndexDirty = true;
  }

  async loadMemoryEmbeddings(agentId) {
    return this.readJson(this.agentPath(agentId, "memory_embeddings.json"), null);
  }

  async saveMemoryEmbeddings(agentId, data) {
    await this.writeJson(this.agentPath(agentId, "memory_embeddings.json"), data);
  }

  async cloneRunUpToRound(sourceRunId, afterRound) {
    const source = await this.loadRun(sourceRunId);
    const newRun = await this.createRunRecord({
      topic: source.topic,
      title: source.title ? `${source.title} (branch)` : source.title,
      rounds: source.rounds,
      settings: source.settings || {},
      userId: source.userId || undefined
    });
    newRun.roundMessages = (source.roundMessages || []).filter((r) => r.round <= afterRound);
    if (source.stages) newRun.stages = source.stages;
    newRun.branchedFrom = { runId: sourceRunId, round: afterRound };
    newRun._researchContext = source._researchContext || "";
    // Background sources have no round; cited pages belong to the round that cited them.
    const sources = (source._researchSources || []).filter((s) => !s.round || s.round <= afterRound);
    if (sources.length > 0) newRun._researchSources = sources;
    return newRun;
  }

  async saveExport(runId, markdownText) {
    const filePath = path.join(this.exportsDir, `${runId}.md`);
    await this.writeText(filePath, markdownText);
    return filePath;
  }

  async listTemplates({ userId } = {}) {
    try {
      const entries = await fs.readdir(this.templatesDir, { withFileTypes: true });
      const templates = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        try {
          const tmpl = await this.readJson(path.join(this.templatesDir, entry.name), null);
          if (tmpl && tmpl.id) templates.push(tmpl);
        } catch { /* skip malformed */ }
      }
      templates.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      if (userId) {
        // Show: own templates + shared templates + ownerless (legacy/admin) templates
        return templates.filter((t) => !t.userId || t.userId === userId || t.shared);
      }
      return templates;
    } catch {
      return [];
    }
  }

  async loadTemplate(templateId) {
    const tmpl = await this.readJson(path.join(this.templatesDir, `${templateId}.json`), null);
    if (!tmpl) throw new AppError("Not found.", 404);
    return tmpl;
  }

  async saveTemplate({ name, topic, rounds, stages, settings, userId, shared }) {
    const id = `tmpl-${randomUUID().slice(0, 8)}`;
    const data = {
      id,
      name: name || "Untitled",
      topic: topic || "",
      rounds: rounds || 4,
      stages: stages || null,
      settings: settings || {},
      createdAt: new Date().toISOString()
    };
    if (userId) data.userId = userId;
    if (shared) data.shared = true;
    await this.writeJson(path.join(this.templatesDir, `${id}.json`), data);
    return data;
  }

  async updateTemplate(templateId, data) {
    await this.writeJson(path.join(this.templatesDir, `${templateId}.json`), data);
  }

  async deleteTemplate(templateId) {
    await fs.unlink(path.join(this.templatesDir, `${templateId}.json`)).catch(() => {});
  }

  async migrateMetaFiles() {
    const entries = await fs.readdir(this.runsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name.endsWith(".meta.json") || entry.name.endsWith(".annotations.json")) continue;
      const runId = entry.name.replace(".json", "");
      const metaPath = this.runMetaPath(runId);
      try {
        await fs.access(metaPath);
      } catch {
        try {
          const run = await this.readJson(path.join(this.runsDir, entry.name), null);
          if (run && run.id) {
            const meta = {
              id: run.id,
              title: run.title,
              topic: run.topic,
              createdAt: run.createdAt,
              updatedAt: run.updatedAt,
              status: run.metadata && run.metadata.status ? run.metadata.status : "unknown"
            };
            if (run.branchedFrom) meta.branchedFrom = run.branchedFrom;
            await this.writeJson(metaPath, meta);
          }
        } catch { /* skip */ }
      }
    }
  }

  async recoverStaleRuns() {
    const entries = await fs.readdir(this.runsDir, { withFileTypes: true });
    const recovered = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".meta.json")) continue;
      try {
        const metaPath = path.join(this.runsDir, entry.name);
        const meta = await this.readJson(metaPath, null);
        if (meta && meta.status === "running") {
          meta.status = "interrupted";
          await this.writeJson(metaPath, meta);
          const run = await this.readJson(this.runPath(meta.id), null);
          if (run && run.metadata) {
            run.metadata.status = "interrupted";
            run.metadata.interruptedAt = new Date().toISOString();
            await this.writeJson(this.runPath(meta.id), run);
          }
          recovered.push(meta.id);
        }
      } catch { /* skip */ }
    }
    this._runIndexDirty = true;
    return recovered;
  }

  async countAgentSessions(agentId) {
    const sessionsDir = path.join(this.agentsDir, agentId, "sessions");
    try {
      const entries = await fs.readdir(sessionsDir);
      return entries.filter((e) => e.endsWith(".json")).length;
    } catch {
      return 0;
    }
  }

  async createUser({ name }) {
    const id = `user-${randomUUID().slice(0, 8)}`;
    const rawKey = `noia-${randomUUID()}`;
    const apiKeyHash = createHash("sha256").update(rawKey).digest("hex");
    const user = { id, name: name || "User", apiKeyHash, createdAt: new Date().toISOString() };
    await fs.mkdir(this.usersDir, { recursive: true });
    await this.writeJson(path.join(this.usersDir, `${id}.json`), user);
    // Return raw key only once — it is not stored
    return { ...user, apiKey: rawKey };
  }

  async listUsers() {
    try {
      const entries = await fs.readdir(this.usersDir, { withFileTypes: true });
      const users = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        try {
          const user = await this.readJson(path.join(this.usersDir, entry.name), null);
          if (user && user.id) users.push(user);
        } catch { /* skip */ }
      }
      return users;
    } catch {
      return [];
    }
  }

  async loadUser(userId) {
    const user = await this.readJson(path.join(this.usersDir, `${userId}.json`), null);
    if (!user) throw new AppError(`User not found: ${userId}`, 404);
    return user;
  }

  /** Resolves to false when there is no such user. */
  async deleteUser(userId) {
    try {
      await fs.unlink(path.join(this.usersDir, `${userId}.json`));
      return true;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  }

  // ── Documents ──

  async saveDocument(docId, data) {
    await fs.mkdir(this.documentsDir, { recursive: true });
    await this.writeJson(path.join(this.documentsDir, `${docId}.json`), data);
  }

  async loadDocument(docId) {
    const doc = await this.readJson(path.join(this.documentsDir, `${docId}.json`), null);
    if (!doc) throw new AppError("Not found.", 404);
    return doc;
  }

  async listDocuments({ userId } = {}) {
    try {
      const entries = await fs.readdir(this.documentsDir, { withFileTypes: true });
      const docs = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        try {
          const doc = await this.readJson(path.join(this.documentsDir, entry.name), null);
          if (doc && doc.id) docs.push(doc);
        } catch { /* skip */ }
      }
      docs.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      if (userId) {
        return docs.filter((d) => !d.userId || d.userId === userId);
      }
      return docs;
    } catch {
      return [];
    }
  }

  async deleteDocument(docId) {
    await fs.unlink(path.join(this.documentsDir, `${docId}.json`)).catch(() => {});
  }
}

module.exports = { FileStore };
