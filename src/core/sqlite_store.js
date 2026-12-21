import path from 'node:path';

let sqliteModPromise = null;
let warnedSqlite = false;
async function getSqliteModule() {
  if (!sqliteModPromise) {
    sqliteModPromise = import('node:sqlite').catch((err) => {
      if (!warnedSqlite) {
        warnedSqlite = true;
        console.warn(`[Kestrel] SQLite mirror disabled (requires Node >=22.5.0): ${err?.message || err}`);
      }
      return null;
    });
  }
  return sqliteModPromise;
}

export class SqliteMirror {
  constructor(homeDir) {
    this.dbPath = path.join(homeDir, 'kestrel.db');
    this.DatabaseSync = null;
    this.ready = false;
  }

  async init() {
    if (this.ready) return true;
    const mod = await getSqliteModule();
    if (!mod?.DatabaseSync) return false;
    this.DatabaseSync = mod.DatabaseSync;
    this.ready = this.withDb(() => true);
    return this.ready;
  }

  withDb(fn) {
    if (!this.DatabaseSync) return false;
    let db = null;
    try {
      db = new this.DatabaseSync(this.dbPath);
      db.exec(`
        PRAGMA journal_mode = DELETE;
        CREATE TABLE IF NOT EXISTS kv_state (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mindmaps (
          root TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      return fn(db);
    } catch {
      return false;
    } finally {
      try { db?.close?.(); } catch {}
    }
  }

  close() {
    // Handles are closed after each operation to prevent Windows EBUSY locks.
  }

  saveStateSnapshot(state) {
    return this.withDb((db) => {
      const stmt = db.prepare(
        'INSERT OR REPLACE INTO kv_state (key, value, updated_at) VALUES (?, ?, ?)'
      );
      stmt.run('app_state', JSON.stringify(state), new Date().toISOString());
      return true;
    });
  }

  saveMindMap(root, mapData) {
    return this.withDb((db) => {
      const stmt = db.prepare(
        'INSERT OR REPLACE INTO mindmaps (root, payload, updated_at) VALUES (?, ?, ?)'
      );
      stmt.run(String(root), JSON.stringify(mapData), new Date().toISOString());
      return true;
    });
  }
}
