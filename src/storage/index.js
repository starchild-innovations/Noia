const path = require("path");
const { config } = require("../config");

// better-sqlite3 is an optional package: npm leaves it out, without an error, where it
// cannot be installed.
function loadSqliteStore(load = () => require("./sqliteStore")) {
  try {
    return load();
  } catch (error) {
    const missing = error.code === "MODULE_NOT_FOUND" && /better-sqlite3/.test(error.message);
    if (!missing && error.code !== "ERR_DLOPEN_FAILED") throw error;
    const plain = new Error(
      `STORAGE_BACKEND=sqlite needs the better-sqlite3 package, which is not installed or does not work with this Node.js (${process.version}). `
      + "It supports Node.js up to 25. Use Node.js 22 or 24 and run \"npm install\" again, or remove STORAGE_BACKEND from .env to keep data in files."
    );
    plain.code = "SQLITE_DRIVER_MISSING";
    throw plain;
  }
}

function createStore() {
  if (config.storageBackend === "sqlite") {
    const { SqliteStore } = loadSqliteStore();
    const dbPath = config.sqlitePath || path.join(config.dataDir, "noia.db");
    return new SqliteStore(dbPath);
  }

  const { FileStore } = require("./fileStore");
  return new FileStore(config.dataDir);
}

module.exports = { createStore, loadSqliteStore };
