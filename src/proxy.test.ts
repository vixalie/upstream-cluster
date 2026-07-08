process.env.DB_PATH = ':memory:';

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { initDb, getDb, migrateGroups } from './db';
import { forwardRequest } from './proxy';
import type { Upstream } from './types';

beforeAll(async () => {
  initDb();
  migrateGroups();
});

afterAll(() => {
  const db = getDb();
  db.close();
});

function makeUpstream(overrides: Partial<Upstream> = {}): Upstream {
  return {
    id: crypto.randomUUID(),
    name: 'mock',
    group: 'default',
    base_url: 'http://placeholder',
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

describe('forwardRequest — header filtering (Mode A: real mock server)', () => {
  let server: ReturnType<typeof Bun.serve>;
  let receivedHeaders: Record<string, string> = {};

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        receivedHeaders = Object.fromEntries(req.headers.entries());
        return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
          headers: {
            'content-type': 'application/json',
            'server': 'nginx',
            'date': 'Wed, 08 Jul 2026 00:00:00 GMT',
            'transfer-encoding': 'chunked',
            'connection': 'close',
            'keep-alive': 'timeout=5',
            'trailer': 'X-Trailer-Foo',
            'upgrade': 'h2c',
            'x-custom': 'passthrough',
            'x-powered-by': 'Express',
            'set-cookie': 'should=bestripped',
            'set-cookie2': 'obsolete=bestripped',
            'vary': 'Accept-Encoding',
          },
        });
      },
    });
  });

  afterAll(() => {
    server.stop();
  });

  it('forwards whitelisted request headers', async () => {
    receivedHeaders = {};
    const req = new Request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'accept': 'application/json',
        'authorization': 'Bearer client-key',
        'x-request-id': 'req-123',
        'cookie': 'session=abc',
      },
      body: '{"model":"x"}',
    });
    const upstream = makeUpstream({ base_url: `http://localhost:${server.port}` });
    await forwardRequest(req, upstream);
    expect(receivedHeaders['content-type']).toBe('application/json');
    expect(receivedHeaders['accept']).toBe('application/json');
    expect(receivedHeaders['x-request-id']).toBe('req-123');
    // cookie should be stripped (not in whitelist)
    expect(receivedHeaders['cookie']).toBeUndefined();
  });

  it('overrides Authorization with upstream.api_key', async () => {
    receivedHeaders = {};
    const req = new Request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      headers: { 'authorization': 'Bearer client-key' },
      body: '{}',
    });
    const upstream = makeUpstream({ base_url: `http://localhost:${server.port}`, api_key: 'upstream-secret' });
    await forwardRequest(req, upstream);
    expect(receivedHeaders['authorization']).toBe('Bearer upstream-secret');
  });

  it('removes Authorization when upstream has no api_key', async () => {
    receivedHeaders = {};
    const req = new Request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      headers: { 'authorization': 'Bearer client-key' },
      body: '{}',
    });
    const upstream = makeUpstream({ base_url: `http://localhost:${server.port}`, api_key: '' });
    await forwardRequest(req, upstream);
    expect(receivedHeaders['authorization']).toBeUndefined();
  });

  it('passes standard and x-* response headers, strips blacklisted ones', async () => {
    const req = new Request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      body: '{}',
    });
    const upstream = makeUpstream({ base_url: `http://localhost:${server.port}` });
    const resp = await forwardRequest(req, upstream);

    // ponytail: narrow blacklist — only security-sensitive / hop-by-hop headers stripped
    expect(resp.headers.get('set-cookie')).toBeNull();
    expect(resp.headers.get('set-cookie2')).toBeNull();
    expect(resp.headers.get('x-powered-by')).toBeNull();
    expect(resp.headers.get('connection')).toBeNull();
    expect(resp.headers.get('keep-alive')).toBeNull();
    expect(resp.headers.get('trailer')).toBeNull();
    expect(resp.headers.get('upgrade')).toBeNull();

    // standard headers pass through
    expect(resp.headers.get('content-type')).toBe('application/json');
    expect(resp.headers.get('server')).toBe('nginx');
    expect(resp.headers.get('date')).toBe('Wed, 08 Jul 2026 00:00:00 GMT');
    expect(resp.headers.get('vary')).toBe('Accept-Encoding');
    expect(resp.headers.get('x-custom')).toBe('passthrough');
  });

  it('passes transfer-encoding through for streaming (SSE) responses', async () => {
    const streamServer = Bun.serve({
      port: 0,
      fetch() {
        return new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode('chunk1\n'));
              await new Promise(r => setTimeout(r, 50));
              controller.enqueue(new TextEncoder().encode('chunk2\n'));
              controller.close();
            },
          }),
          {
            headers: {
              'content-type': 'text/event-stream',
              'transfer-encoding': 'chunked',
            },
          },
        );
      },
    });
    try {
      const req = new Request('http://proxy.local/v1/chat/completions', {
        method: 'POST',
        body: '{}',
      });
      const upstream = makeUpstream({ base_url: `http://localhost:${streamServer.port}` });
      const resp = await forwardRequest(req, upstream);
      // ponytail: delayed enqueue forces chunked encoding (immediate close gets content-length'd)
      expect(resp.headers.get('transfer-encoding')).toBe('chunked');
      expect(resp.headers.get('content-type')).toBe('text/event-stream');
      // ponytail: defensive — verify no duplicate transfer-encoding header from proxy/auto-add
      const teEntries = [...resp.headers].filter(([k]) => k === 'transfer-encoding');
      expect(teEntries.length).toBe(1);
    } finally {
      streamServer.stop();
    }
  });
});

describe('forwardRequest — error handling (Mode B: unreachable address)', () => {
  it('returns 502 on connection error', async () => {
    const req = new Request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      body: '{}',
    });
    // Use an unreachable address — will get connection refused
    const upstream = makeUpstream({ base_url: 'http://127.0.0.1:1' });
    const resp = await forwardRequest(req, upstream);
    expect(resp.status).toBe(502);
  });
});

describe('forwardRequest — degraded routing', () => {
  let server: ReturnType<typeof Bun.serve>;
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'content-type': 'application/json' },
        });
      },
    });
  });
  afterAll(() => server.stop());

  it('adds X-Upstream-Degraded header when degraded=true', async () => {
    const req = new Request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      body: '{}',
    });
    const upstream = makeUpstream({
      base_url: `http://localhost:${server.port}`,
      name: 'degraded-up',
    });
    const resp = await forwardRequest(req, upstream, 'default', 5000, true);
    expect(resp.status).toBe(200);
    expect(resp.headers.get('X-Upstream-Degraded')).toBe('true');
  });

  it('does not add X-Upstream-Degraded header when degraded=false', async () => {
    const req = new Request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      body: '{}',
    });
    const upstream = makeUpstream({ base_url: `http://localhost:${server.port}` });
    const resp = await forwardRequest(req, upstream);
    expect(resp.headers.get('X-Upstream-Degraded')).toBeNull();
  });
});
