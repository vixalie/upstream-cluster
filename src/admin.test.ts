// 设置测试环境变量 — 必须在模块加载前
process.env.DB_PATH = ':memory:';
process.env.ADMIN_TOKEN = 'test-admin-token-123456';
process.env.ADMIN_PASSWORD = 'test-admin-password-123456';
process.env.HEALTH_CHECK_INTERVAL = '600000'; // 防止健康检查干扰

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'bun:test';

// 动态导入（env 已在模块求值前设置）
let db: Awaited<typeof import('./db')>;
let admin: Awaited<typeof import('./admin')>;
let health: Awaited<typeof import('./health')>;

const ADMIN_TOKEN = 'test-admin-token-123456';
const authHeader = { Authorization: `Bearer ${ADMIN_TOKEN}` };

function api(path: string, method = 'GET', options?: { body?: unknown; headers?: Record<string, string> }): Promise<Response> {
  const url = new URL(path, 'http://x.test');
  const headers: Record<string, string> = { ...options?.headers };
  if (options?.body) {
    headers['content-type'] = 'application/json';
  }
  return admin.handleAdminRequest(
    new Request(url, {
      method,
      headers,
      body: options?.body ? JSON.stringify(options.body) : undefined,
    }),
    url,
  ) as Promise<Response>;
}

function authedApi(path: string, method = 'GET', options?: { body?: unknown }): Promise<Response> {
  return api(path, method, { ...options, headers: authHeader });
}

beforeAll(async () => {
  db = await import('./db');
  admin = await import('./admin');
  health = await import('./health');

  db.initDb();
  db.migrateGroups();
});

beforeEach(() => {
  const database = db.getDb();
  database.exec('DELETE FROM upstreams');
  database.exec("DELETE FROM `groups` WHERE name != 'default'");
  db.migrateGroups();
});

afterAll(() => {
  db.getDb().close();
});

// ── 认证拦截 ──

describe('authentication guard', () => {
  it('rejects unauthenticated requests to /admin/health', async () => {
    const resp = await api('/admin/health');
    expect(resp.status).toBe(401);
  });

  it('rejects unauthenticated requests to /admin/upstreams', async () => {
    const resp = await api('/admin/upstreams');
    expect(resp.status).toBe(401);
  });

  it('rejects unauthenticated requests to /admin/groups', async () => {
    const resp = await api('/admin/groups');
    expect(resp.status).toBe(401);
  });
});

// ── /admin/health ──

describe('GET /admin/health', () => {
  it('returns zero counts when empty', async () => {
    const resp = await authedApi('/admin/health');
    expect(resp.status).toBe(200);
    const body = await resp.json() as Record<string, unknown>;
    expect(body.total).toBe(0);
    expect(body.healthy).toBe(0);
    expect(body.unhealthy).toBe(0);
  });

  it('reflects upstream counts', async () => {
    db.createUpstream(makeUpstream({ healthy: 1, name: 'a' }));
    db.createUpstream(makeUpstream({ healthy: 0, name: 'b' }));
    const resp = await authedApi('/admin/health');
    const body = await resp.json() as Record<string, unknown>;
    expect(body.total).toBe(2);
    expect(body.healthy).toBe(1);
  });

  it('supports group filter parameter', async () => {
    db.createUpstream(makeUpstream({ group: 'default', name: 'def' }));
    db.createUpstream(makeUpstream({ group: 'other', name: 'oth' }));
    const resp = await authedApi('/admin/health?group=default');
    const body = await resp.json() as Record<string, unknown>;
    expect(body.total).toBe(1);
  });
});

// ── /admin/upstreams CRUD ──

describe('CRUD /admin/upstreams', () => {
  it('lists empty upstreams', async () => {
    const resp = await authedApi('/admin/upstreams');
    expect(resp.status).toBe(200);
    const body = await resp.json() as unknown[];
    expect(body).toHaveLength(0);
  });

  it('creates an upstream', async () => {
    const resp = await authedApi('/admin/upstreams', 'POST', {
      body: { name: 'test-up', base_url: 'http://llm:8080', group: 'default' },
    });
    expect(resp.status).toBe(201);
    const body = await resp.json() as Record<string, unknown>;
    expect(body.name).toBe('test-up');
    expect(body.base_url).toBe('http://llm:8080');
  });

  it('creates upstream with default group', async () => {
    const resp = await authedApi('/admin/upstreams', 'POST', {
      body: { name: 'no-group', base_url: 'http://example.com' },
    });
    expect(resp.status).toBe(201);
    const body = await resp.json() as Record<string, unknown>;
    expect(body.group).toBe('default');
  });

  it('rejects creation without name', async () => {
    const resp = await authedApi('/admin/upstreams', 'POST', {
      body: { base_url: 'http://x.com' },
    });
    expect(resp.status).toBe(400);
  });

  it('rejects creation without base_url', async () => {
    const resp = await authedApi('/admin/upstreams', 'POST', {
      body: { name: 'x' },
    });
    expect(resp.status).toBe(400);
  });

  it('rejects invalid URL', async () => {
    const resp = await authedApi('/admin/upstreams', 'POST', {
      body: { name: 'bad', base_url: 'not-a-url' },
    });
    expect(resp.status).toBe(400);
  });

  it('rejects invalid group name pattern', async () => {
    const resp = await authedApi('/admin/upstreams', 'POST', {
      body: { name: 'bad-group', base_url: 'http://x.com', group: 'has space!' },
    });
    expect(resp.status).toBe(400);
  });

  it('gets upstream by id', async () => {
    const created = db.createUpstream(makeUpstream({ name: 'get-me' }));
    const resp = await authedApi(`/admin/upstreams/${created.id}`);
    expect(resp.status).toBe(200);
    const body = await resp.json() as Record<string, unknown>;
    expect(body.name).toBe('get-me');
  });

  it('returns 404 for non-existent upstream', async () => {
    const resp = await authedApi('/admin/upstreams/nonexistent-id');
    expect(resp.status).toBe(404);
  });

  it('updates upstream fields', async () => {
    const created = db.createUpstream(makeUpstream({ name: 'before' }));
    const resp = await authedApi(`/admin/upstreams/${created.id}`, 'PATCH', {
      body: { name: 'after', weight: 10 },
    });
    expect(resp.status).toBe(200);
    const body = await resp.json() as Record<string, unknown>;
    expect(body.name).toBe('after');
    expect(body.weight).toBe(10);
  });

  it('rejects update with invalid URL', async () => {
    const created = db.createUpstream(makeUpstream({ name: 'before2' }));
    const resp = await authedApi(`/admin/upstreams/${created.id}`, 'PATCH', {
      body: { base_url: 'bad-url' },
    });
    expect(resp.status).toBe(400);
  });

  it('soft-deletes upstream', async () => {
    const created = db.createUpstream(makeUpstream({ name: 'to-delete' }));
    const resp = await authedApi(`/admin/upstreams/${created.id}`, 'DELETE');
    expect(resp.status).toBe(204);
    expect(db.getUpstream(created.id)).toBeNull();
  });

  it('returns 404 on deleting already deleted upstream', async () => {
    const created = db.createUpstream(makeUpstream({ name: 'gone' }));
    db.deleteUpstream(created.id);
    const resp = await authedApi(`/admin/upstreams/${created.id}`, 'DELETE');
    expect(resp.status).toBe(404);
  });

  it('normalizes base_url trailing slash on create', async () => {
    const resp = await authedApi('/admin/upstreams', 'POST', {
      body: { name: 'trailing', base_url: 'http://example.com/' },
    });
    const body = await resp.json() as Record<string, unknown>;
    expect(body.base_url).toBe('http://example.com');
  });

  it('lists upstreams filtered by group', async () => {
    db.createUpstream(makeUpstream({ group: 'g1', name: 'a' }));
    db.createUpstream(makeUpstream({ group: 'g2', name: 'b' }));
    const resp = await authedApi('/admin/upstreams?group=g1');
    const body = await resp.json() as Array<Record<string, unknown>>;
    expect(body).toHaveLength(1);
    expect(body[0]!.name).toBe('a');
  });
});

// ── /admin/groups CRUD ──

describe('CRUD /admin/groups', () => {
  it('lists default group', async () => {
    const resp = await authedApi('/admin/groups');
    expect(resp.status).toBe(200);
    const body = await resp.json() as Array<Record<string, unknown>>;
    const names = body.map(g => g.name);
    expect(names).toContain('default');
  });

  it('creates a group', async () => {
    const resp = await authedApi('/admin/groups', 'POST', {
      body: { name: 'newgroup', api_key: 'key123', description: 'test' },
    });
    expect(resp.status).toBe(201);
    const body = await resp.json() as Record<string, unknown>;
    expect(body.name).toBe('newgroup');
    expect(body.api_key).toBe('key123');
  });

  it('rejects creating duplicate group', async () => {
    await authedApi('/admin/groups', 'POST', { body: { name: 'dup' } });
    const resp = await authedApi('/admin/groups', 'POST', { body: { name: 'dup' } });
    expect(resp.status).toBe(409);
  });

  it('rejects creating group with invalid name', async () => {
    const resp = await authedApi('/admin/groups', 'POST', { body: { name: 'bad name!' } });
    expect(resp.status).toBe(400);
  });

  it('gets group by name', async () => {
    db.createGroup('getgroup', 'k1');
    const resp = await authedApi('/admin/groups/getgroup');
    expect(resp.status).toBe(200);
    const body = await resp.json() as Record<string, unknown>;
    expect(body.name).toBe('getgroup');
    expect(body.has_key).toBe(true);
  });

  it('returns 404 for non-existent group', async () => {
    const resp = await authedApi('/admin/groups/no-such-group');
    expect(resp.status).toBe(404);
  });

  it('updates group api_key', async () => {
    db.createGroup('updgroup', 'oldkey');
    const resp = await authedApi('/admin/groups/updgroup', 'PATCH', {
      body: { api_key: 'newkey' },
    });
    expect(resp.status).toBe(200);
    const body = await resp.json() as Record<string, unknown>;
    expect(body.api_key).toBe('newkey');
  });

  it('deletes empty group', async () => {
    db.createGroup('emptygroup');
    const resp = await authedApi('/admin/groups/emptygroup', 'DELETE');
    expect(resp.status).toBe(204);
    expect(db.getGroup('emptygroup')).toBeNull();
  });

  it('refuses to delete group with upstreams', async () => {
    db.createGroup('occupied');
    db.createUpstream(makeUpstream({ group: 'occupied', name: 'occ' }));
    const resp = await authedApi('/admin/groups/occupied', 'DELETE');
    expect(resp.status).toBe(409);
  });
});

// ── /admin/upstreams/:id/check ──

describe('POST /admin/upstreams/:id/check', () => {
  it('returns 404 for non-existent upstream', async () => {
    const resp = await authedApi('/admin/upstreams/no-such/check', 'POST');
    expect(resp.status).toBe(404);
  });
});

// ── 404 for unknown paths ──

describe('unknown path', () => {
  it('returns 404 for unknown admin path', async () => {
    const resp = await authedApi('/admin/nonexistent');
    expect(resp.status).toBe(404);
  });
});

// ── Helper ──

function makeUpstream(overrides: Partial<Parameters<typeof db.createUpstream>[0]> = {}): Parameters<typeof db.createUpstream>[0] {
  const defaults = {
    id: crypto.randomUUID(),
    name: `up-${Math.random().toString(36).slice(2, 8)}`,
    group: 'default' as string,
    base_url: `http://localhost:${Math.floor(Math.random() * 10000)}`,
    api_key: '',
    weight: 1,
    priority: 0,
    is_active: 1 as 0 | 1,
    healthy: 1 as 0 | 1,
    health_check_path: '/v1/models',
    consecutive_success: 3,
    consecutive_404: 0,
    unhealthy_at: null as string | null,
    last_health_check: null as string | null,
    last_error: '',
    deleted_at: null as string | null,
    created_at: '',
    updated_at: '',
  };
  return { ...defaults, ...overrides };
}
