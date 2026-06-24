// 集成测试：启动真实 Bun.serve() 代理 + mock upstream HTTP
// 注意：
// 1. bun test 在同一进程中运行所有测试文件，env vars 会被覆盖
// 2. 使用 dynamic import 确保 env vars 在 db.ts 等模块加载前设置好
// 3. 集成测试期望 standalone 运行：`bun test tests/proxy.test.ts`
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';

const PROXY_BASE = 'http://localhost:18765';
let mockUpstream: ReturnType<typeof Bun.serve>;
let teardown: () => Promise<void> = async () => {};

beforeAll(async () => {
  // 必须在任何 src/ 模块加载前设置 env vars
  process.env.DB_PATH = `/tmp/upstream-it-${crypto.randomUUID()}.db`;
  process.env.ADMIN_TOKEN = 'test-token';
  process.env.ADMIN_PASSWORD = 'test-pwd';
  process.env.HEALTH_CHECK_INTERVAL = '600000';
  process.env.HEALTH_CHECK_TIMEOUT = '2000';
  process.env.RECOVERY_THRESHOLD = '1';
  process.env.PORT = '18765';
  process.env.STARTUP_CHECK_TIMEOUT = '0';

  // 动态 import（确保 env vars 已设置）
  const { initDb, getDb, migrateGroups, createUpstream } = await import('../src/db');
  const { loadAdminUiAssets } = await import('../src/admin-ui');

  // 直接定义所需的最小字段（避免对 types.ts 的循环 import）
  type TestUpstream = {
    id: string;
    name: string;
    group: string;
    base_url: string;
    api_key: string;
    weight: number;
    priority: number;
    is_active: 0 | 1;
    healthy: 0 | 1;
    health_check_path: string;
    consecutive_success: number;
    last_health_check: string | null;
    last_error: string;
    deleted_at: string | null;
    created_at: string;
    updated_at: string;
  };

  initDb();
  migrateGroups();
  await loadAdminUiAssets();

  // 启动 mock upstream
  mockUpstream = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/v1/chat/completions') {
        const body = (await req.json()) as { stream?: boolean };
        if (body.stream) {
          return new Response(
            new ReadableStream({
              async start(controller) {
                for (const word of ['Hi', 'from', 'mock']) {
                  controller.enqueue(`data: {"choices":[{"delta":{"content":"${word} "}}]}\n\n`);
                  await new Promise(r => setTimeout(r, 10));
                }
                controller.enqueue('data: [DONE]\n\n');
                controller.close();
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return Response.json({
          id: 'chatcmpl-it-1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Hello from mock!' }, finish_reason: 'stop' }],
        });
      }
      if (url.pathname === '/v1/models') {
        return Response.json({
          object: 'list',
          data: [
            { id: 'qwen-7b', object: 'model', created: 1, owned_by: 'mock' },
            { id: 'llama-3', object: 'model', created: 2, owned_by: 'mock' },
          ],
        });
      }
      return new Response('not found', { status: 404 });
    },
  });
  const mockPort = mockUpstream.port as number;

  // 注册 upstream
  const u: TestUpstream = {
    id: crypto.randomUUID(),
    name: 'mock',
    group: 'default',
    base_url: `http://localhost:${mockPort}`,
    api_key: '',
    weight: 1,
    priority: 0,
    is_active: 1,
    healthy: 1,
    health_check_path: '/v1/models',
    consecutive_success: 3,
    last_health_check: null,
    last_error: '',
    deleted_at: null,
    created_at: '',
    updated_at: '',
  };
  createUpstream(u as Parameters<typeof createUpstream>[0]);

  // 启动代理服务器
  await import('../index');
  await new Promise(resolve => setTimeout(resolve, 200));

  // 强制把 healthy 设回 1（避免健康检查 race condition）
  getDb().run(`UPDATE upstreams SET healthy = 1 WHERE name = 'mock'`);

  teardown = async () => {
    if (mockUpstream) mockUpstream.stop();
    try {
      const { unlinkSync } = await import('fs');
      unlinkSync(process.env.DB_PATH!);
    } catch {}
  };
});

afterAll(async () => {
  await teardown();
  // 不调用 process.exit，让 bun test 显示汇总
});

describe('e2e: health probe', () => {
  it('GET /health returns 200', async () => {
    const resp = await fetch(`${PROXY_BASE}/health`);
    expect(resp.status).toBe(200);
    const body = await resp.json() as { status: string };
    expect(body.status).toBe('ok');
  });
});

describe('e2e: admin API auth', () => {
  it('GET /admin/health without token returns 302 to login', async () => {
    const resp = await fetch(`${PROXY_BASE}/admin/health`, { redirect: 'manual' });
    expect(resp.status).toBe(302);
    expect(resp.headers.get('location')).toBe('/admin/login');
  });

  it('GET /admin/health with valid token returns 200', async () => {
    const resp = await fetch(`${PROXY_BASE}/admin/health`, {
      headers: { 'Authorization': 'Bearer test-token' },
    });
    expect(resp.status).toBe(200);
  });
});

describe('e2e: proxy forwarding', () => {
  it('POST /v1/chat/completions with ADMIN_TOKEN forwards to mock', async () => {
    const resp = await fetch(`${PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: 'test', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(resp.status).toBe(200);
    const body = await resp.json() as { choices: Array<{ message: { content: string } }> };
    expect(body.choices[0]!.message.content).toBe('Hello from mock!');
  });

  it('POST /v1/chat/completions stream:true returns SSE', async () => {
    const resp = await fetch(`${PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: 'test', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    });
    expect(resp.status).toBe(200);
    expect(resp.headers.get('content-type')).toBe('text/event-stream');
  });
});

describe('e2e: model aggregation', () => {
  it('GET /v1/models returns aggregated models list', async () => {
    const resp = await fetch(`${PROXY_BASE}/v1/models`, {
      headers: { 'Authorization': 'Bearer test-token' },
    });
    expect(resp.status).toBe(200);
    const body = await resp.json() as { object: string; data: Array<{ id: string }> };
    expect(body.object).toBe('list');
    expect(body.data.length).toBeGreaterThan(0);
    const ids = body.data.map(m => m.id);
    expect(ids).toContain('qwen-7b');
    expect(ids).toContain('llama-3');
  });
});
