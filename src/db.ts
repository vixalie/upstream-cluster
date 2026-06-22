import { Database } from 'bun:sqlite';
import path from 'path';
import type { Upstream } from './types';

const DB_PATH = process.env.DB_PATH || path.join(process.cwd(), 'upstream.db');

let db: Database | null = null;

export function initDb(): void {
  db = new Database(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS upstreams (
        id                  TEXT PRIMARY KEY,
        name                TEXT NOT NULL,
        \`group\`             TEXT NOT NULL DEFAULT 'default',
        base_url            TEXT NOT NULL UNIQUE,
        api_key             TEXT DEFAULT '',
        weight              INTEGER DEFAULT 1,
        is_active           INTEGER DEFAULT 1,
        healthy             INTEGER DEFAULT 0,
        priority            INTEGER DEFAULT 0,
        health_check_path   TEXT DEFAULT '/v1/models',
        consecutive_success INTEGER DEFAULT 0,
        last_health_check   TEXT,
        last_error          TEXT DEFAULT '',
        deleted_at          TEXT,
        created_at          TEXT DEFAULT (datetime('now')),
        updated_at          TEXT DEFAULT (datetime('now'))
    );
  `);
}

// ponytail: getDb() 仅供 seed/测试使用。生产代码应通过封装方法访问，避免 SQL 分散。
export function getDb(): Database {
  if (!db) throw new Error('Database not initialized. Call initDb() first.');
  return db;
}

export function listHealthyUpstreams(group: string): Upstream[] {
  // ponytail: Phase 1 不显式处理 SQL 错误，异常冒泡至 main() 的全局 catch，返回 500 JSON。
  return getDb()
    .query<Upstream, [string]>(
      `SELECT id, name, \`group\`, base_url, api_key, weight, priority,
              is_active, healthy, health_check_path, consecutive_success,
              last_health_check, last_error, deleted_at, created_at, updated_at
         FROM upstreams
        WHERE \`group\` = ? AND healthy = 1 AND is_active = 1 AND deleted_at IS NULL
        ORDER BY priority DESC`,
    )
    .all(group);
}
