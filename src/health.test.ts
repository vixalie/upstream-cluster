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
    process.env.FAILURE_404_THRESHOLD = '3';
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
    consecutive_404: 0,
    unhealthy_at: null,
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

  it('single 404 does not mark unhealthy, increments consecutive_404', async () => {
    const u = makeUpstream({ healthy: 1 });
    createUpstream(u);
    await checkUpstream(u, mockFetch(async () => new Response('not found', { status: 404 })));
    const fetched = getUpstream(u.id);
    expect(fetched!.healthy).toBe(1);
    expect(fetched!.consecutive_404).toBe(1);
    expect(fetched!.consecutive_success).toBe(0);
  });

  it('3 consecutive 404 marks unhealthy and sets unhealthy_at', async () => {
    const u = makeUpstream({ healthy: 1 });
    createUpstream(u);
    const notFound = mockFetch(async () => new Response('not found', { status: 404 }));
    await checkUpstream(u, notFound);
    await checkUpstream(getUpstream(u.id)!, notFound);
    // 第 2 次后计数应为 2
    expect(getUpstream(u.id)!.consecutive_404).toBe(2);
    expect(getUpstream(u.id)!.healthy).toBe(1);
    // 第 3 次触发 markUpstreamHealth 重置计数并标记 unhealthy
    await checkUpstream(getUpstream(u.id)!, notFound);
    const fetched = getUpstream(u.id);
    expect(fetched!.healthy).toBe(0);
    expect(fetched!.consecutive_404).toBe(0);
    expect(fetched!.last_error).toContain('连续 3 次 404');
    expect(fetched!.unhealthy_at).not.toBeNull();
  });

  it('healthy_at is not overwritten by subsequent checks', async () => {
    const u = makeUpstream({ healthy: 1 });
    createUpstream(u);
    const notFound = mockFetch(async () => new Response('not found', { status: 404 }));
    await checkUpstream(u, notFound);
    await checkUpstream(getUpstream(u.id)!, notFound);
    await checkUpstream(getUpstream(u.id)!, notFound);
    const firstUnhealthyAt = getUpstream(u.id)!.unhealthy_at;
    // 继续第 4 次 404 不应更新 unhealthy_at
    await checkUpstream(getUpstream(u.id)!, notFound);
    const fetched = getUpstream(u.id);
    expect(fetched!.unhealthy_at).toBe(firstUnhealthyAt);
  });

  it('after unhealthy, 200 incrementally recovers via consecutive_success', async () => {
    process.env.RECOVERY_THRESHOLD = '2';
    const u = makeUpstream({ healthy: 1, consecutive_404: 3 });
    createUpstream(u);
    // 先通过 markUpstreamHealth 标记 unhealthy（模拟连续 3 次 404 已触发）
    const { markUpstreamHealth } = await import('./db');
    markUpstreamHealth(u.id, false, '连续 3 次 404');
    expect(getUpstream(u.id)!.healthy).toBe(0);

    const ok = mockFetch(async () => new Response('ok', { status: 200 }));
    await checkUpstream(getUpstream(u.id)!, ok);
    expect(getUpstream(u.id)!.healthy).toBe(0);
    expect(getUpstream(u.id)!.consecutive_success).toBe(1);
    expect(getUpstream(u.id)!.unhealthy_at).not.toBeNull();

    await checkUpstream(getUpstream(u.id)!, ok);
    const fetched = getUpstream(u.id);
    expect(fetched!.healthy).toBe(1);
    expect(fetched!.unhealthy_at).toBeNull();
  });

  it('5xx immediately marks unhealthy and is not treated as 404', async () => {
    const u = makeUpstream({ healthy: 1 });
    createUpstream(u);
    await checkUpstream(u, mockFetch(async () => new Response('error', { status: 502 })));
    const fetched = getUpstream(u.id);
    expect(fetched!.healthy).toBe(0);
    expect(fetched!.consecutive_404).toBe(0);
    expect(fetched!.last_error).toContain('HTTP 502');
  });

  it('404 resets consecutive_success to 0', async () => {
    process.env.RECOVERY_THRESHOLD = '3';
    const u = makeUpstream({ healthy: 1, consecutive_success: 2 });
    createUpstream(u);
    await checkUpstream(u, mockFetch(async () => new Response('not found', { status: 404 })));
    const fetched = getUpstream(u.id);
    expect(fetched!.consecutive_success).toBe(0);
  });

  it('200 resets consecutive_404 to 0 atomically', async () => {
    const u = makeUpstream({ healthy: 1, consecutive_404: 2 });
    createUpstream(u);
    await checkUpstream(u, mockFetch(async () => new Response('ok', { status: 200 })));
    const fetched = getUpstream(u.id);
    expect(fetched!.consecutive_404).toBe(0);
    expect(fetched!.consecutive_success).toBe(1);
  });

  it('FAILURE_404_THRESHOLD=0 falls back to immediate mark unhealthy on 404', async () => {
    process.env.FAILURE_404_THRESHOLD = '0';
    const u = makeUpstream({ healthy: 1 });
    createUpstream(u);
    await checkUpstream(u, mockFetch(async () => new Response('not found', { status: 404 })));
    const fetched = getUpstream(u.id);
    expect(fetched!.healthy).toBe(0);
    expect(fetched!.last_error).toContain('HTTP 404');
  });
});

describe('manualCheck', () => {
  it('returns error for non-existent upstream', async () => {
    const result = await manualCheck('nonexistent-id');
    expect(result.healthy).toBe(false);
    expect(result.error).toBe('Upstream not found');
  });
});
