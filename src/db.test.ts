process.env.DB_PATH = ':memory:';

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import {
  initDb,
  getDb,
  createUpstream,
  getUpstream,
  listUpstreams,
  listHealthyUpstreams,
  updateUpstream,
  deleteUpstream,
  markUpstreamHealth,
  updateSuccessCountAtomic,
  update404CountAtomic,
  reset404Count,
  resetAllConsecutiveSuccess,
  listDegradedCandidates,
  getGroup,
  listGroups,
  createGroup,
  updateGroup,
  deleteGroup,
  countGroupUpstreams,
  migrateGroups,
} from './db';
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
  db.exec("DELETE FROM `groups` WHERE name != 'default'");
  migrateGroups();
});

function makeUpstream(overrides: Partial<Upstream> = {}): Upstream {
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

describe('initDb', () => {
  it('creates upstreams and groups tables', () => {
    const db = getDb();
    const tables = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
      .all();
    expect(tables.map(t => t.name)).toContain('upstreams');
    expect(tables.map(t => t.name)).toContain('groups');
  });
});

describe('createUpstream', () => {
  it('inserts and returns the upstream', () => {
    const u = makeUpstream({ name: 'a' });
    createUpstream(u);
    const fetched = getUpstream(u.id);
    expect(fetched).not.toBeNull();
    expect(fetched!.name).toBe('a');
  });

  it('strips trailing slashes from base_url on update', () => {
    const u = makeUpstream({ base_url: 'http://a.com/' });
    createUpstream(u);
    updateUpstream(u.id, { base_url: 'http://a.com/withslash/' });
    const fetched = getUpstream(u.id);
    expect(fetched!.base_url).toBe('http://a.com/withslash');
  });
});

describe('listUpstreams / getUpstream', () => {
  it('excludes soft-deleted upstreams', () => {
    const u = makeUpstream({ name: 'a' });
    createUpstream(u);
    deleteUpstream(u.id);
    expect(listUpstreams()).toHaveLength(0);
  });

  it('getUpstream returns null for soft-deleted', () => {
    const u = makeUpstream({ name: 'a' });
    createUpstream(u);
    deleteUpstream(u.id);
    expect(getUpstream(u.id)).toBeNull();
  });
});

describe('deleteUpstream', () => {
  it('soft-deletes by setting deleted_at', () => {
    const u = makeUpstream();
    createUpstream(u);
    expect(deleteUpstream(u.id)).toBe(true);
    const row = getDb()
      .query<{ deleted_at: string | null }, [string]>(
        `SELECT deleted_at FROM upstreams WHERE id = ?`,
      )
      .get(u.id);
    expect(row?.deleted_at).not.toBeNull();
  });

  it('returns false for already deleted', () => {
    const u = makeUpstream();
    createUpstream(u);
    deleteUpstream(u.id);
    expect(deleteUpstream(u.id)).toBe(false);
  });
});

describe('updateUpstream', () => {
  it('partially updates fields', () => {
    const u = makeUpstream({ weight: 1, priority: 0 });
    createUpstream(u);
    updateUpstream(u.id, { weight: 5 });
    const fetched = getUpstream(u.id);
    expect(fetched!.weight).toBe(5);
    expect(fetched!.priority).toBe(0);
  });

  it('creates the group automatically if missing on group change', () => {
    const u = makeUpstream();
    createUpstream(u);
    updateUpstream(u.id, { group: 'newgroup' });
    expect(getGroup('newgroup')).not.toBeNull();
  });
});

describe('listHealthyUpstreams', () => {
  it('returns only healthy + active + not deleted', () => {
    createUpstream(makeUpstream({ healthy: 1, is_active: 1, name: 'ok' }));
    createUpstream(makeUpstream({ healthy: 0, name: 'unhealthy' }));
    const u = makeUpstream({ name: 'to-delete' });
    createUpstream(u);
    deleteUpstream(u.id);
    const list = listHealthyUpstreams('default');
    expect(list).toHaveLength(1);
    expect(list[0]!.name).toBe('ok');
  });
});

describe('markUpstreamHealth', () => {
  it('updates healthy flag and last_error', () => {
    const u = makeUpstream();
    createUpstream(u);
    markUpstreamHealth(u.id, false, 'connect refused');
    const fetched = getUpstream(u.id);
    expect(fetched!.healthy).toBe(0);
    expect(fetched!.last_error).toBe('connect refused');
  });

  it('sets unhealthy_at on healthy→unhealthy transition', () => {
    const u = makeUpstream({ healthy: 1 });
    createUpstream(u);
    expect(getUpstream(u.id)!.unhealthy_at).toBeNull();
    markUpstreamHealth(u.id, false, 'boom');
    expect(getUpstream(u.id)!.unhealthy_at).not.toBeNull();
    const firstAt = getUpstream(u.id)!.unhealthy_at;
    // 再次 markUpstreamHealth(false) 不应覆盖 unhealthy_at
    markUpstreamHealth(u.id, false, 'boom2');
    expect(getUpstream(u.id)!.unhealthy_at).toBe(firstAt);
  });

  it('clears unhealthy_at on unhealthy→healthy transition', () => {
    const u = makeUpstream({ healthy: 1 });
    createUpstream(u);
    markUpstreamHealth(u.id, false, 'boom');
    expect(getUpstream(u.id)!.unhealthy_at).not.toBeNull();
    markUpstreamHealth(u.id, true);
    expect(getUpstream(u.id)!.unhealthy_at).toBeNull();
  });

  it('resets consecutive_404 on health change in either direction', () => {
    const u = makeUpstream({ healthy: 1, consecutive_404: 2 });
    createUpstream(u);
    markUpstreamHealth(u.id, false);
    expect(getUpstream(u.id)!.consecutive_404).toBe(0);
    update404CountAtomic(u.id);
    update404CountAtomic(u.id);
    markUpstreamHealth(u.id, true);
    expect(getUpstream(u.id)!.consecutive_404).toBe(0);
  });
});

describe('update404CountAtomic', () => {
  it('returns the new incremented count', () => {
    const u = makeUpstream();
    createUpstream(u);
    expect(update404CountAtomic(u.id)).toBe(1);
    expect(update404CountAtomic(u.id)).toBe(2);
    expect(update404CountAtomic(u.id)).toBe(3);
    const fetched = getUpstream(u.id);
    expect(fetched!.consecutive_404).toBe(3);
    expect(fetched!.consecutive_success).toBe(0);
  });

  it('resets consecutive_success to 0 on increment', () => {
    const u = makeUpstream({ consecutive_success: 5 });
    createUpstream(u);
    update404CountAtomic(u.id);
    expect(getUpstream(u.id)!.consecutive_success).toBe(0);
  });

  it('returns 0 when upstream id does not exist', () => {
    expect(update404CountAtomic('nonexistent')).toBe(0);
  });
});

describe('reset404Count', () => {
  it('zeros consecutive_404', () => {
    const u = makeUpstream();
    createUpstream(u);
    update404CountAtomic(u.id);
    update404CountAtomic(u.id);
    reset404Count(u.id);
    expect(getUpstream(u.id)!.consecutive_404).toBe(0);
  });
});

describe('listDegradedCandidates', () => {
  // ponytail: 用 SQLite 的 datetime() 而不是 JavaScript ISO 字符串——保证格式与 datetime('now') 一致
  function setUnhealthyAt(id: string, expr: string): void {
    getDb().run(`UPDATE upstreams SET unhealthy_at = ${expr} WHERE id = ?`, [id]);
  }

  it('returns unhealthy active upstreams within grace window', () => {
    const recent = makeUpstream({ name: 'recent', healthy: 0 });
    const old = makeUpstream({ name: 'old', healthy: 0 });
    const active = makeUpstream({ name: 'active', healthy: 1 });
    const deleted = makeUpstream({ name: 'deleted', healthy: 0 });
    const inactive = makeUpstream({ name: 'inactive', healthy: 0 });
    createUpstream(recent);
    createUpstream(old);
    createUpstream(active);
    createUpstream(deleted);
    createUpstream(inactive);
    setUnhealthyAt(recent.id, `datetime('now', '-5 seconds')`);
    setUnhealthyAt(old.id, `datetime('now', '-5 minutes')`);
    setUnhealthyAt(deleted.id, `datetime('now', '-5 seconds')`);
    setUnhealthyAt(inactive.id, `datetime('now', '-5 seconds')`);
    getDb().run(`UPDATE upstreams SET deleted_at = datetime('now') WHERE id = ?`, [deleted.id]);
    getDb().run(`UPDATE upstreams SET is_active = 0 WHERE id = ?`, [inactive.id]);

    const candidates = listDegradedCandidates('default', 60_000);
    expect(candidates.map(u => u.name)).toEqual(['recent']);
  });

  it('returns candidates sorted by unhealthy_at DESC', () => {
    const u1 = makeUpstream({ name: 'u1', healthy: 0 });
    const u2 = makeUpstream({ name: 'u2', healthy: 0 });
    createUpstream(u1);
    createUpstream(u2);
    setUnhealthyAt(u1.id, `datetime('now', '-20 seconds')`);
    setUnhealthyAt(u2.id, `datetime('now', '-5 seconds')`);
    const candidates = listDegradedCandidates('default', 60_000);
    expect(candidates.map(u => u.name)).toEqual(['u2', 'u1']);
  });

  it('returns empty list when no degraded candidates', () => {
    expect(listDegradedCandidates('default', 60_000)).toEqual([]);
  });

  it('respects grace window cutoff', () => {
    const u = makeUpstream({ name: 'stale', healthy: 0 });
    createUpstream(u);
    setUnhealthyAt(u.id, `datetime('now', '-5 minutes')`);
    expect(listDegradedCandidates('default', 60_000)).toEqual([]);
  });
});

describe('updateSuccessCountAtomic', () => {
  it('increments consecutive_success by 1', () => {
    const u = makeUpstream();
    createUpstream(u);
    updateSuccessCountAtomic(u.id);
    updateSuccessCountAtomic(u.id);
    const fetched = getUpstream(u.id);
    expect(fetched!.consecutive_success).toBe(2);
  });
});

describe('resetAllConsecutiveSuccess', () => {
  it('zeros all consecutive_success', () => {
    const u1 = makeUpstream();
    const u2 = makeUpstream();
    createUpstream(u1);
    createUpstream(u2);
    updateSuccessCountAtomic(u1.id);
    updateSuccessCountAtomic(u2.id);
    resetAllConsecutiveSuccess();
    expect(getUpstream(u1.id)!.consecutive_success).toBe(0);
    expect(getUpstream(u2.id)!.consecutive_success).toBe(0);
  });
});

describe('groups', () => {
  it('createGroup / getGroup / listGroups', () => {
    createGroup('test');
    expect(getGroup('test')?.name).toBe('test');
    expect(listGroups().map(g => g.name)).toContain('test');
  });

  it('updateGroup updates fields', () => {
    createGroup('test', 'old-key');
    updateGroup('test', { api_key: 'new-key' });
    expect(getGroup('test')!.api_key).toBe('new-key');
  });

  it('deleteGroup succeeds for empty group', () => {
    createGroup('empty');
    expect(deleteGroup('empty')).toBe(true);
    expect(getGroup('empty')).toBeNull();
  });
});

describe('countGroupUpstreams', () => {
  it('counts total and healthy correctly', () => {
    createUpstream(makeUpstream({ healthy: 1, name: 'a' }));
    createUpstream(makeUpstream({ healthy: 1, name: 'b' }));
    createUpstream(makeUpstream({ healthy: 0, name: 'c' }));
    const c = countGroupUpstreams('default');
    expect(c.total).toBe(3);
    expect(c.healthy).toBe(2);
  });
});

describe('migrateGroups', () => {
  it('creates default group', () => {
    const g = getGroup('default');
    expect(g).not.toBeNull();
  });

  it('creates groups for upstreams with missing groups', () => {
    createUpstream(makeUpstream({ group: 'auto-group' }));
    getDb().exec("DELETE FROM `groups` WHERE name = 'auto-group'");
    migrateGroups();
    expect(getGroup('auto-group')).not.toBeNull();
  });
});
