process.env.DB_PATH = ':memory:';
process.env.HEALTH_CHECK_TIMEOUT = '500';
// 注意：RECOVERY_THRESHOLD 通过 env 传给 health.ts，但被其他测试覆盖
// 这里直接验证行为，不依赖具体的 threshold 值

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { initDb, getDb, createUpstream, getUpstream, migrateGroups } from './db';
import { checkUpstream, manualCheck } from './health';
import type { Upstream } from './types';

beforeAll(() => {
  initDb();
  migrateGroups();
});

afterAll(() => {
  const db = getDb();
  db.close();
});

  beforeEach(() => {
    const db = getDb();
    db.exec('DELETE FROM upstreams');
    process.env.RECOVERY_THRESHOLD = '3';
  });

  function makeUpstream(overrides: Partial<Upstream> = {}): Upstream {
  return {
    id: crypto.randomUUID(),
    name: `up-${Math.random().toString(36).slice(2, 8)}`,
    group: 'default',
    base_url: 'http://localhost:11434',
    api_key: '',
    weight: 1,
    priority: 0,
    is_active: 1,
    healthy: 0,
    health_check_path: '/v1/models',
    consecutive_success: 0,
    last_health_check: null,
    last_error: '',
    deleted_at: null,
    created_at: '',
    updated_at: '',
    ...overrides,
  };
}

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const mockFetch = (fn: FetchFn): typeof fetch => fn as unknown as typeof fetch;

describe('checkUpstream', () => {
  it('marks unhealthy on non-200 response', async () => {
    const u = makeUpstream();
    createUpstream(u);
    await checkUpstream(u, mockFetch(async () => new Response('error', { status: 500 })));
    const fetched = getUpstream(u.id);
    expect(fetched!.healthy).toBe(0);
    expect(fetched!.last_error).toContain('HTTP 500');
  });

  it('increments consecutive_success on success when below threshold', async () => {
    const u = makeUpstream();
    createUpstream(u);
    await checkUpstream(u, mockFetch(async () => new Response('ok', { status: 200 })));
    const fetched = getUpstream(u.id);
    expect(fetched!.consecutive_success).toBe(1);
    expect(fetched!.healthy).toBe(0);
  });

  it('marks healthy after 3 consecutive successes', async () => {
    const u = makeUpstream();
    createUpstream(u);
    const ok = mockFetch(async () => new Response('ok', { status: 200 }));
    await checkUpstream(u, ok);
    await checkUpstream(getUpstream(u.id)!, ok);
    await checkUpstream(getUpstream(u.id)!, ok);
    const fetched = getUpstream(u.id);
    expect(fetched!.healthy).toBe(1);
  });

  it('resets consecutive_success on failure', async () => {
    const u = makeUpstream();
    createUpstream(u);
    const ok = mockFetch(async () => new Response('ok', { status: 200 }));
    const fail = mockFetch(async () => new Response('err', { status: 500 }));
    await checkUpstream(u, ok);
    await checkUpstream(getUpstream(u.id)!, ok);
    await checkUpstream(getUpstream(u.id)!, fail);
    const fetched = getUpstream(u.id);
    expect(fetched!.consecutive_success).toBe(0);
    expect(fetched!.healthy).toBe(0);
  });

  it('marks unhealthy on network error', async () => {
    const u = makeUpstream({ healthy: 1 });
    createUpstream(u);
    const fail = mockFetch(async () => {
      throw new Error('connect refused');
    });
    await checkUpstream(u, fail);
    const fetched = getUpstream(u.id);
    expect(fetched!.healthy).toBe(0);
    expect(fetched!.last_error).toContain('connect refused');
  });
});

describe('manualCheck', () => {
  it('returns error for non-existent upstream', async () => {
    const result = await manualCheck('nonexistent-id');
    expect(result.healthy).toBe(false);
    expect(result.error).toBe('Upstream not found');
  });
});
