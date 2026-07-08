process.env.DB_PATH = ':memory:';

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { initDb, createUpstream, deleteUpstream, getDb, listUpstreams } from './db';
import { selectUpstream, selectDegradedUpstream } from './balancer';
import type { Upstream } from './types';

beforeAll(() => {
  initDb();
});

afterAll(() => {
  const db = getDb();
  db.close();
});

function makeUpstream(overrides: Partial<Upstream>): Upstream {
  return {
    id: crypto.randomUUID(),
    name: `up-${Math.random().toString(36).slice(2, 8)}`,
    group: 'default',
    base_url: `http://localhost:${Math.floor(Math.random() * 10000)}`,
    api_key: '',
    weight: 1,
    priority: 0,
    is_active: 1,
    healthy: 1,
    health_check_path: '/v1/models',
    consecutive_success: 3,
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

describe('selectUpstream', () => {
  beforeEach(() => {
    const db = getDb();
    db.exec('DELETE FROM upstreams');
    db.exec("DELETE FROM `groups` WHERE name != 'default'");
  });

  it('returns null when group has no upstream', () => {
    expect(selectUpstream('default')).toBeNull();
  });

  it('returns null when all upstreams are unhealthy', () => {
    const u = makeUpstream({ healthy: 0 });
    createUpstream(u);
    expect(selectUpstream('default')).toBeNull();
  });

  it('returns null when all upstreams are disabled', () => {
    const u = makeUpstream({ is_active: 0, healthy: 1 });
    createUpstream(u);
    expect(selectUpstream('default')).toBeNull();
  });

  it('returns null when upstream is soft-deleted', () => {
    const u = makeUpstream({ healthy: 1 });
    createUpstream(u);
    deleteUpstream(u.id);
    expect(selectUpstream('default')).toBeNull();
  });

  it('selects the highest-priority upstream', () => {
    createUpstream(makeUpstream({ priority: 0, name: 'low' }));
    createUpstream(makeUpstream({ priority: 10, name: 'high' }));
    createUpstream(makeUpstream({ priority: 5, name: 'mid' }));
    const u = selectUpstream('default');
    expect(u?.name).toBe('high');
  });

  it('filters by group correctly', () => {
    createUpstream(makeUpstream({ group: 'default', name: 'def-up' }));
    createUpstream(makeUpstream({ group: 'llama', name: 'llama-up' }));
    expect(selectUpstream('default')?.name).toBe('def-up');
    expect(selectUpstream('llama')?.name).toBe('llama-up');
  });

  it('weighted distribution roughly matches weights over many calls', () => {
    createUpstream(makeUpstream({ name: 'heavy', weight: 9, priority: 1 }));
    createUpstream(makeUpstream({ name: 'light', weight: 1, priority: 1 }));
    const counts: Record<string, number> = { heavy: 0, light: 0 };
    for (let i = 0; i < 5000; i++) {
      const u = selectUpstream('default');
      if (u) counts[u.name] = (counts[u.name] ?? 0) + 1;
    }
    const ratio = counts.heavy! / counts.light!;
    expect(ratio).toBeGreaterThan(7);
    expect(ratio).toBeLessThan(11);
  });
});

describe('selectDegradedUpstream', () => {
  beforeEach(() => {
    const db = getDb();
    db.exec('DELETE FROM upstreams');
  });

  function setUnhealthyAt(id: string, expr: string): void {
    getDb().run(`UPDATE upstreams SET unhealthy_at = ${expr} WHERE id = ?`, [id]);
  }

  it('returns null when all upstreams are healthy', () => {
    createUpstream(makeUpstream({ name: 'h', healthy: 1 }));
    expect(selectDegradedUpstream('default', 60_000)).toBeNull();
  });

  it('picks the most recently unhealthy upstream within grace window', () => {
    const u1 = makeUpstream({ name: 'old', healthy: 0 });
    const u2 = makeUpstream({ name: 'recent', healthy: 0 });
    createUpstream(u1);
    createUpstream(u2);
    setUnhealthyAt(u1.id, `datetime('now', '-20 seconds')`);
    setUnhealthyAt(u2.id, `datetime('now', '-2 seconds')`);
    expect(selectDegradedUpstream('default', 60_000)?.name).toBe('recent');
  });

  it('returns null when degraded upstream is outside grace window', () => {
    const u = makeUpstream({ name: 'stale', healthy: 0 });
    createUpstream(u);
    setUnhealthyAt(u.id, `datetime('now', '-5 minutes')`);
    expect(selectDegradedUpstream('default', 60_000)).toBeNull();
  });

  it('filters out soft-deleted and inactive degraded upstreams', () => {
    const cand = makeUpstream({ name: 'cand', healthy: 0, is_active: 1, deleted_at: null });
    const inactive = makeUpstream({ name: 'inactive', healthy: 0, is_active: 0 });
    createUpstream(cand);
    createUpstream(inactive);
    setUnhealthyAt(cand.id, `datetime('now', '-2 seconds')`);
    setUnhealthyAt(inactive.id, `datetime('now', '-2 seconds')`);
    expect(selectDegradedUpstream('default', 60_000)?.name).toBe('cand');
  });
});
