// What Noia says at startup about a page built from another version, and about a
// missing SQLite driver.
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { oldPageWarning } = require("../src/utils/pageBuild");
const { loadSqliteStore } = require("../src/storage");

describe("startup checks", () => {
  it("warns when the page was built from another version", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "noia-page-"));
    const put = (name, data) => fs.writeFileSync(path.join(root, name), JSON.stringify(data));
    try {
      put("package.json", { version: "0.2.0" });
      assert.equal(oldPageWarning(root), null, "nothing built");
      fs.mkdirSync(path.join(root, "dist"));
      assert.match(oldPageWarning(root), /built from an earlier version, but this is Noia 0\.2\.0\. Run "npm run build"/);
      put("dist/build-info.json", { version: "0.1.9" });
      assert.match(oldPageWarning(root), /built from version 0\.1\.9/);
      put("dist/build-info.json", { version: "0.2.0" });
      assert.equal(oldPageWarning(root), null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("other loading errors are not mistaken for a missing driver", () => {
    assert.throws(() => loadSqliteStore(() => { throw new Error("boom"); }), /^Error: boom$/);
  });

  it("STORAGE_BACKEND=sqlite without its driver stops with one plain line", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "noia-nodriver-"));
    const hide = path.join(tmp, "hide.cjs");
    fs.writeFileSync(hide, `const M = require("module"); const real = M._resolveFilename;
      M._resolveFilename = function (name, ...rest) {
        if (name === "better-sqlite3") { const e = new Error("Cannot find module 'better-sqlite3'"); e.code = "MODULE_NOT_FOUND"; throw e; }
        return real.call(this, name, ...rest);
      };`);
    try {
      const out = spawnSync(process.execPath, ["--require", hide, "server.js"], {
        cwd: path.join(__dirname, ".."),
        encoding: "utf8",
        timeout: 30000,
        env: { ...process.env, STORAGE_BACKEND: "sqlite", SQLITE_PATH: path.join(tmp, "n.db"), OPENAI_API_KEY: "test", LLM_PROVIDER: "openai", PORT: "3934" }
      });
      assert.equal(out.status, 1, out.stderr);
      assert.match(out.stderr, /STORAGE_BACKEND=sqlite needs the better-sqlite3 package/);
      assert.doesNotMatch(out.stderr, /\n\s+at /);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("a SQLITE_PATH that cannot be opened stops with one plain line, in the migration too", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "noia-nofolder-"));
    const run = (script, dbPath) => spawnSync(process.execPath, [script], {
      cwd: path.join(__dirname, ".."),
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, STORAGE_BACKEND: "sqlite", SQLITE_PATH: dbPath, OPENAI_API_KEY: "test", LLM_PROVIDER: "openai", PORT: "3934" }
    });
    try {
      const missing = path.join(tmp, "nowhere", "n.db");
      for (const script of ["server.js", "scripts/migrate-to-sqlite.js"]) {
        const out = run(script, missing);
        assert.equal(out.status, 1, out.stderr);
        assert.ok(out.stderr.includes(`The folder of the SQLite database does not exist: ${path.join(tmp, "nowhere")}. Create it, or correct SQLITE_PATH.`), out.stderr);
        assert.doesNotMatch(out.stderr, /\n\s+at /);
      }
      assert.ok(!fs.existsSync(path.join(tmp, "nowhere")));
      const notADatabase = path.join(tmp, "notes.txt");
      fs.writeFileSync(notADatabase, "just some notes, not a database file at all ".repeat(40));
      const out = run("server.js", notADatabase);
      assert.equal(out.status, 1);
      assert.match(out.stderr, /could not be opened: file is not a database\. Check SQLITE_PATH\./);
      assert.doesNotMatch(out.stderr, /\n\s+at /);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
