import path from 'node:path';

let sqliteModPromise = null;
async function getSqliteModule() {
  if (!sqliteModPromise) {
    sqliteModPromise = import('node:sqlite').catch(() => null);
  }
  return sqliteModPromise;
}

export class SqliteMirror {
  constructor(homeDir) {
    this.dbPath = path.join(homeDir, 'kestrel.db');
    this.db = null;
    this.ready = false;
  }

  async init() {
    if (this.ready) return true;
    const mod = await getSqliteModule();
    if (!mod?.DatabaseSync) return false;
    try {
      this.db = new mod.DatabaseSync(this.dbPath);
      this.db.exec(`
        PRAGMA journal_mode = WAL;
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
      this.ready = true;
      return true;
    } catch {
      this.db = null;
      return false;
    }
  }

  saveStateSnapshot(state) {
    if (!this.db) return false;
    try {
      const stmt = this.db.prepare(
        'INSERT OR REPLACE INTO kv_state (key, value, updated_at) VALUES (?, ?, ?)'
      );
      stmt.run('app_state', JSON.stringify(state), new Date().toISOString());
      return true;
    } catch {
      return false;
    }
  }

  saveMindMap(root, mapData) {
    if (!this.db) return false;
    try {
      const stmt = this.db.prepare(
        'INSERT OR REPLACE INTO mindmaps (root, payload, updated_at) VALUES (?, ?, ?)'
      );
      stmt.run(String(root), JSON.stringify(mapData), new Date().toISOString());
      return true;
    } catch {
      return false;
    }
  }
}
