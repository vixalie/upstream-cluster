import { Database } from 'bun:sqlite';
import path from 'path';
import type { Upstream, UpstreamUpdate, Group } from './types';

function getDbPath(): string {
  return process.env.DB_PATH || path.join(process.cwd(), 'upstream.db');
}

let db: Database | null = null;

// ponytail: getDb() 仅供 seed/测试使用。生产代码应通过封装方法访问，避免 SQL 分散。
export function getDb(): Database {
  if (!db) throw new Error('Database not initialized. Call initDb() first.');
  return db;
}

export function initDb(): void {
  db = new Database(getDbPath());
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS upstreams (
        id                  TEXT PRIMARY KEY,
        name                TEXT NOT NULL,
        \`group\`             TEXT NOT NULL DEFAULT 'default',
        base_url            TEXT NOT NULL,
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
  // ponytail: base_url 唯一性仅对未删除的记录生效，允许软删除后用同 URL 重建
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_upstreams_base_url_active
    ON upstreams (base_url) WHERE deleted_at IS NULL`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS \`groups\` (
        name        TEXT PRIMARY KEY,
        api_key     TEXT DEFAULT '',
        description TEXT DEFAULT '',
        created_at  TEXT DEFAULT (datetime('now')),
        updated_at  TEXT DEFAULT (datetime('now'))
    );
  `);
}

const UPSTREAM_COLUMNS = `id, name, \`group\`, base_url, api_key, weight, priority,
  is_active, healthy, health_check_path, consecutive_success,
  last_health_check, last_error, deleted_at, created_at, updated_at`;

export function listHealthyUpstreams(group: string): Upstream[] {
  // ponytail: Phase 1 不显式处理 SQL 错误，异常冒泡至 main() 的全局 catch，返回 500 JSON。
  return getDb()
    .query<Upstream, [string]>(
      `SELECT ${UPSTREAM_COLUMNS}
         FROM upstreams
        WHERE \`group\` = ? AND healthy = 1 AND is_active = 1 AND deleted_at IS NULL
        ORDER BY priority DESC`,
    )
    .all(group);
}

export function listUpstreams(group?: string): Upstream[] {
  const database = getDb();
  if (group) {
    return database
      .query<Upstream, [string]>(
        `SELECT ${UPSTREAM_COLUMNS} FROM upstreams WHERE \`group\` = ? AND deleted_at IS NULL ORDER BY priority DESC`,
      )
      .all(group);
  }
  return database
    .query<Upstream, []>(
      `SELECT ${UPSTREAM_COLUMNS} FROM upstreams WHERE deleted_at IS NULL ORDER BY priority DESC`,
    )
    .all();
}

export function getUpstream(id: string): Upstream | null {
  const row = getDb()
    .query<Upstream, [string]>(
      `SELECT ${UPSTREAM_COLUMNS} FROM upstreams WHERE id = ? AND deleted_at IS NULL`,
    )
    .get(id);
  return row ?? null;
}

export function createUpstream(data: Upstream): Upstream {
  getDb()
    .query(
      `INSERT INTO upstreams (id, name, \`group\`, base_url, api_key, weight, priority,
          is_active, healthy, health_check_path, consecutive_success, last_error)
       VALUES ($id, $name, $group, $base_url, $api_key, $weight, $priority,
          $is_active, $healthy, $health_check_path, $consecutive_success, $last_error)`,
    )
    .run({
      $id: data.id,
      $name: data.name,
      $group: data.group,
      $base_url: data.base_url,
      $api_key: data.api_key,
      $weight: data.weight,
      $priority: data.priority,
      $is_active: data.is_active,
      $healthy: data.healthy,
      $health_check_path: data.health_check_path,
      $consecutive_success: data.consecutive_success,
      $last_error: data.last_error,
    });
  return data;
}

export function updateUpstream(id: string, data: Partial<UpstreamUpdate>): Upstream | null {
  const database = getDb();
  const fields: string[] = [];
  const values: (string | number)[] = [];

  if ('base_url' in data && data.base_url) {
    try {
      const parsed = new URL(data.base_url);
      data.base_url = parsed.toString().replace(/\/+$/, '');
    } catch {
      throw new Error('Invalid base_url');
    }
  }

  if ('group' in data && data.group) {
    if (!getGroup(data.group)) {
      createGroup(data.group);
    }
  }

  const allowed: (keyof UpstreamUpdate)[] = [
    'name', 'base_url', 'api_key', 'weight', 'priority', 'is_active', 'group', 'health_check_path',
  ];
  for (const key of allowed) {
    if (key in data) {
      fields.push(`\`${key}\` = ?`);
      values.push((data as Record<string, string | number>)[key] as string | number);
    }
  }

  if (fields.length === 0) return getUpstream(id);

  fields.push('updated_at = datetime(\'now\')');
  values.push(id);

  database.run(
    `UPDATE upstreams SET ${fields.join(', ')} WHERE id = ? AND deleted_at IS NULL`,
    values,
  );
  return getUpstream(id);
}

export function deleteUpstream(id: string): boolean {
  const result = getDb()
    .query<{ changes: number }, [string]>(
      `UPDATE upstreams SET deleted_at = datetime('now'), updated_at = datetime('now')
        WHERE id = ? AND deleted_at IS NULL`,
    )
    .run(id);
  return result.changes > 0;
}

export function markUpstreamHealth(id: string, healthy: boolean, errorMsg = ''): void {
  getDb().run(
    `UPDATE upstreams
        SET healthy = ?,
            last_health_check = datetime('now'),
            last_error = ?,
            consecutive_success = 0,
            updated_at = datetime('now')
      WHERE id = ?`,
    [healthy ? 1 : 0, errorMsg, id],
  );
}

export function updateSuccessCountAtomic(id: string): void {
  getDb().run(
    `UPDATE upstreams
        SET consecutive_success = consecutive_success + 1,
            updated_at = datetime('now')
      WHERE id = ?`,
    [id],
  );
}

export function resetAllConsecutiveSuccess(): void {
  getDb().run(
    `UPDATE upstreams SET consecutive_success = 0, updated_at = datetime('now') WHERE deleted_at IS NULL`,
  );
}

export function listAllActiveUpstreams(): Upstream[] {
  return getDb()
    .query<Upstream, []>(
      `SELECT ${UPSTREAM_COLUMNS} FROM upstreams WHERE deleted_at IS NULL ORDER BY priority DESC`,
    )
    .all();
}

export function getGroup(name: string): Group | null {
  const row = getDb()
    .query<Group, [string]>(
      `SELECT name, api_key, description, created_at, updated_at FROM \`groups\` WHERE name = ?`,
    )
    .get(name);
  return row ?? null;
}

export function listGroups(): Group[] {
  return getDb()
    .query<Group, []>(
      `SELECT name, api_key, description, created_at, updated_at FROM \`groups\` ORDER BY name`,
    )
    .all();
}

export function createGroup(name: string, apiKey = '', description = ''): Group {
  getDb()
    .query(
      `INSERT OR IGNORE INTO \`groups\` (name, api_key, description) VALUES ($name, $api_key, $description)`,
    )
    .run({ $name: name, $api_key: apiKey, $description: description });
  return getGroup(name)!;
}

export function updateGroup(
  name: string,
  data: Partial<Pick<Group, 'api_key' | 'description'>>,
): Group | null {
  const database = getDb();
  const fields: string[] = [];
  const values: (string | number)[] = [];

  if ('api_key' in data) {
    fields.push('api_key = ?');
    values.push(data.api_key ?? '');
  }
  if ('description' in data) {
    fields.push('description = ?');
    values.push(data.description ?? '');
  }

  if (fields.length === 0) return getGroup(name);

  fields.push('updated_at = datetime(\'now\')');
  values.push(name);

  database.run(
    `UPDATE \`groups\` SET ${fields.join(', ')} WHERE name = ?`,
    values,
  );
  return getGroup(name);
}

export function deleteGroup(name: string): boolean {
  const result = getDb()
    .query<{ changes: number }, [string]>(
      `DELETE FROM \`groups\` WHERE name = ?`,
    )
    .run(name);
  return result.changes > 0;
}

export function countGroupUpstreams(name: string): { total: number; healthy: number } {
  const row = getDb()
    .query<{ total: number; healthy: number }, [string]>(
      `SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN healthy = 1 THEN 1 ELSE 0 END) AS healthy
         FROM upstreams
        WHERE \`group\` = ? AND deleted_at IS NULL`,
    )
    .get(name);
  return { total: row?.total ?? 0, healthy: row?.healthy ?? 0 };
}

export function migrateGroups(): void {
  const database = getDb();
  database.run(`INSERT OR IGNORE INTO \`groups\` (name) VALUES ('default')`);
  database.run(`
    INSERT OR IGNORE INTO \`groups\` (name)
    SELECT DISTINCT \`group\` FROM upstreams
     WHERE \`group\` NOT IN (SELECT name FROM \`groups\`)
  `);
}
