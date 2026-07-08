process.env.DB_PATH = ':memory:';

import { describe, it, expect, beforeAll, afterAll, spyOn } from 'bun:test';
import { initDb, getDb, migrateGroups } from './db';
import * as dbModule from './db';
import { forwardRequest } from './proxy';
import * as logger from './logger';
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

// ponytail: helper 把 req 拆成 (method, url, headers, body string) 喂给新签名
// 用 clone().text() 避免外部测试代码消费 body 后影响
async function callProxy(
  req: Request,
  upstream: Upstream,
  opts: {
    groupName?: string;
    isStreaming?: boolean;
    clientSignal?: AbortSignal;
    degraded?: boolean;
  } = {},
): Promise<Response> {
  const body = req.method === 'GET' || req.method === 'HEAD'
    ? undefined
    : await req.clone().text();
  return forwardRequest(
    req.method,
    req.url,
    req.headers,
    body,
    upstream,
    opts.groupName,
    opts.isStreaming,
    opts.clientSignal,
    opts.degraded,
  );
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
    await callProxy(req, upstream);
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
    await callProxy(req, upstream);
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
    await callProxy(req, upstream);
    expect(receivedHeaders['authorization']).toBeUndefined();
  });

  it('passes standard and x-* response headers, strips blacklisted ones', async () => {
    const req = new Request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      body: '{}',
    });
    const upstream = makeUpstream({ base_url: `http://localhost:${server.port}` });
    const resp = await callProxy(req, upstream);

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
      const resp = await callProxy(req, upstream);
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
    const resp = await callProxy(req, upstream);
    expect(resp.status).toBe(502);
  });

  it('passes client abort to upstream and returns 502', async () => {
    // ponytail: 客户端断连 → req.signal 触发 → 上游 fetch 收到 AbortError → 502
    const slowServer = Bun.serve({
      port: 0,
      async fetch() {
        await new Promise(r => setTimeout(r, 1000));
        return new Response('{}');
      },
    });
    try {
      const controller = new AbortController();
      const req = new Request('http://proxy.local/v1/chat/completions', {
        method: 'POST',
        body: '{}',
        signal: controller.signal,
      });
      const upstream = makeUpstream({ base_url: `http://localhost:${slowServer.port}` });
      setTimeout(() => controller.abort(), 50);
      const resp = await callProxy(req, upstream, { clientSignal: controller.signal });
      expect(resp.status).toBe(502);
    } finally {
      slowServer.stop();
    }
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
    const resp = await callProxy(req, upstream, { degraded: true });
    expect(resp.status).toBe(200);
    expect(resp.headers.get('X-Upstream-Degraded')).toBe('true');
  });

  it('does not add X-Upstream-Degraded header when degraded=false', async () => {
    const req = new Request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      body: '{}',
    });
    const upstream = makeUpstream({ base_url: `http://localhost:${server.port}` });
    const resp = await callProxy(req, upstream);
    expect(resp.headers.get('X-Upstream-Degraded')).toBeNull();
  });
});

describe('forwardRequest — streaming timeouts', () => {
  // ponytail: 流式请求分两类超时——fetch 用 STREAM_HARD_TIMEOUT，流包装空闲超时
  // 默认 STREAM_IDLE_TIMEOUT=600000（10min），测试用 env 调到 100ms 加速

  function makeSlowStreamServer(chunks: { delayMs: number; data?: string }[]): { server: ReturnType<typeof Bun.serve>; port: number } {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(
          new ReadableStream({
            async start(controller) {
              for (const chunk of chunks) {
                await new Promise(r => setTimeout(r, chunk.delayMs));
                if (chunk.data === undefined) {
                  controller.close();
                  return;
                }
                controller.enqueue(new TextEncoder().encode(chunk.data));
              }
              controller.close();
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    return { server, port: server.port as number };
  }

  it('non-streaming requests use REQUEST_TIMEOUT (60s default)', async () => {
    // ponytail: 非流式请求不调用 withIdleTimeout，走 REQUEST_TIMEOUT
    const { server, port } = makeSlowStreamServer([{ delayMs: 30, data: 'hello' }]);
    try {
      process.env.REQUEST_TIMEOUT = '2000';
      const req = new Request('http://proxy.local/v1/chat/completions', {
        method: 'POST',
        body: '{}',
      });
      const upstream = makeUpstream({ base_url: `http://localhost:${port}` });
      const resp = await callProxy(req, upstream, { isStreaming: false });
      expect(resp.status).toBe(200);
      const text = await resp.text();
      expect(text).toBe('hello');
    } finally {
      server.stop();
      delete process.env.REQUEST_TIMEOUT;
    }
  });

  it('streaming requests deliver all chunks within idle timeout', async () => {
    // ponytail: 流式请求——3 个 chunk 间隔 30ms，远小于 idle 100ms，全部到达
    const { server, port } = makeSlowStreamServer([
      { delayMs: 30, data: 'chunk1\n' },
      { delayMs: 30, data: 'chunk2\n' },
      { delayMs: 30, data: 'chunk3\n' },
      { delayMs: 30 },
    ]);
    try {
      process.env.STREAM_IDLE_TIMEOUT = '1000';
      process.env.STREAM_HARD_TIMEOUT = '5000';
      const req = new Request('http://proxy.local/v1/chat/completions', {
        method: 'POST',
        body: '{}',
      });
      const upstream = makeUpstream({ base_url: `http://localhost:${port}` });
      const resp = await callProxy(req, upstream, { isStreaming: true });
      const text = await resp.text();
      expect(text).toBe('chunk1\nchunk2\nchunk3\n');
    } finally {
      server.stop();
      delete process.env.STREAM_IDLE_TIMEOUT;
      delete process.env.STREAM_HARD_TIMEOUT;
    }
  });

  it('idle timeout cancels stream — does NOT call markUpstreamHealth', async () => {
    // ponytail: 流式空闲超时触发 → reader.cancel() 停止消费，markUpstreamHealth 不被调用
    // （避免把正常慢响应错误标 unhealthy）
    const warnSpy = spyOn(logger, 'warn').mockImplementation(() => {});
    const markSpy = spyOn(dbModule, 'markUpstreamHealth');
    try {
      // 第一个 chunk 立即到达，第二个 chunk 间隔超过 idle 阈值
      const { server, port } = makeSlowStreamServer([
        { delayMs: 0, data: 'first\n' },
        { delayMs: 500, data: 'should_not_arrive\n' },
        { delayMs: 0, data: 'final\n' },
      ]);
      try {
        process.env.STREAM_IDLE_TIMEOUT = '100';
        process.env.STREAM_HARD_TIMEOUT = '5000';
        const req = new Request('http://proxy.local/v1/chat/completions', {
          method: 'POST',
          body: '{}',
        });
        const upstream = makeUpstream({ base_url: `http://localhost:${port}`, name: 'idle-test' });
        const resp = await callProxy(req, upstream, { isStreaming: true });
        expect(resp.status).toBe(200);
        // 客户端读取已发送的 chunk，遇到 cancel 后流结束
        const text = await resp.text();
        // ponytail: 空闲超时切断流，'first\n' 已发送，'should_not_arrive\n' 还未发就被取消
        expect(text).toBe('first\n');
        // 验证 WARN 日志被记录
        const warnCalls = warnSpy.mock.calls.filter(c => c[1]?.includes('Stream idle timeout'));
        expect(warnCalls.length).toBeGreaterThan(0);
        // ponytail: 关键——空闲超时不应触发 markUpstreamHealth
        expect(markSpy).not.toHaveBeenCalled();
      } finally {
        server.stop();
        delete process.env.STREAM_IDLE_TIMEOUT;
        delete process.env.STREAM_HARD_TIMEOUT;
      }
    } finally {
      warnSpy.mockRestore();
      markSpy.mockRestore();
    }
  });

  it('hard timeout fires when total stream duration exceeds STREAM_HARD_TIMEOUT', async () => {
    // ponytail: 流式硬限——总时长超阈值触发 reader.cancel()
    const { server, port } = makeSlowStreamServer([
      { delayMs: 0, data: 'a' },
      { delayMs: 200, data: 'b' },
      { delayMs: 200, data: 'c' },
      { delayMs: 200, data: 'd' },
    ]);
    try {
      process.env.STREAM_IDLE_TIMEOUT = '1000';
      process.env.STREAM_HARD_TIMEOUT = '300';
      const req = new Request('http://proxy.local/v1/chat/completions', {
        method: 'POST',
        body: '{}',
      });
      const upstream = makeUpstream({ base_url: `http://localhost:${port}` });
      const resp = await callProxy(req, upstream, { isStreaming: true });
      const text = await resp.text();
      // ponytail: hard timeout 在 300ms 时触发，至少前 2 个 chunk 到达
      expect(text.length).toBeLessThan(4);
      expect(text.length).toBeGreaterThan(0);
    } finally {
      server.stop();
      delete process.env.STREAM_IDLE_TIMEOUT;
      delete process.env.STREAM_HARD_TIMEOUT;
    }
  });

  it('non-streaming request still times out at REQUEST_TIMEOUT', async () => {
    // ponytail: 非流式 60s 超时——测试用 100ms 加速验证
    const slowServer = Bun.serve({
      port: 0,
      async fetch() {
        await new Promise(r => setTimeout(r, 1000));
        return new Response('{}');
      },
    });
    try {
      process.env.REQUEST_TIMEOUT = '100';
      const req = new Request('http://proxy.local/v1/chat/completions', {
        method: 'POST',
        body: '{}',
      });
      const upstream = makeUpstream({ base_url: `http://localhost:${slowServer.port}` });
      const resp = await callProxy(req, upstream);
      // ponytail: AbortError → 502
      expect(resp.status).toBe(502);
    } finally {
      slowServer.stop();
      delete process.env.REQUEST_TIMEOUT;
    }
  });

  it('degraded streaming request uses DEGRADED_REQUEST_TIMEOUT regardless of stream flag', async () => {
    // ponytail: 降级请求一律用 5s 短超时，不走流式 hard/idle
    const slowServer = Bun.serve({
      port: 0,
      async fetch() {
        await new Promise(r => setTimeout(r, 1000));
        return new Response('{}');
      },
    });
    try {
      process.env.DEGRADED_REQUEST_TIMEOUT = '100';
      const req = new Request('http://proxy.local/v1/chat/completions', {
        method: 'POST',
        body: '{}',
      });
      const upstream = makeUpstream({ base_url: `http://localhost:${slowServer.port}` });
      // 即使传 isStreaming=true，degraded 也用 DEGRADED_REQUEST_TIMEOUT
      const resp = await callProxy(req, upstream, { isStreaming: true, degraded: true });
      expect(resp.status).toBe(502);
    } finally {
      slowServer.stop();
      delete process.env.DEGRADED_REQUEST_TIMEOUT;
    }
  });
});
