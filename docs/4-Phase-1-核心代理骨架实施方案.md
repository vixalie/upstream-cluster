# Phase 1：核心代理骨架实施方案

> 基于详细需求记录 v2、路线图、Group API Key 设计文档，结合 Think 推演后形成的 Phase 1 实施细案。

---

## 修订记录

| 日期 | 版本 | 内容 |
|------|------|------|
| 2026-06-22 | v1 | 初始版本，基于需求 v2 + 路线图 + Think 推演产出 |

---

## 一、背景与目标

### 1.1 范围

Phase 1 是 **LLM Upstream Proxy** 的第一个里程碑，目标是从零构建一个**能转发请求的最小代理服务**。

### 1.2 交付物

| 模块 | 文件 | 职责 |
|------|------|------|
| 类型定义 | `src/types.ts` | Upstream 完整类型（基于需求 v2 schema） |
| 数据库 | `src/db.ts` | SQLite 初始化（WAL + busy_timeout）、完整建表、健康 upstream 查询 |
| 负载均衡 | `src/balancer.ts` | 按 group 过滤 + 优先级 + 加权轮询选择 |
| 请求转发 | `src/proxy.ts` | 通用转发、SSE 管道、header 处理、轻量取消传播、超时 |
| 入口 | `src/index.ts` | Bun.serve()、路由分发、服务启动 |

### 1.3 成功标准

- [ ] `bun run index.ts` 启动成功，监听配置端口
- [ ] `curl POST /v1/chat/completions` 代理到 default 组健康 upstream
- [ ] SSE 流式响应正常（`stream: true`）
- [ ] upstream 返回 4xx/5xx 透传给客户端
- [ ] 超时（60s）自动断开上游连接
- [ ] 无健康 upstream 时返回 `503 Service Unavailable`
- [ ] 客户端断开流式请求时，上游连接被取消（减轻 GPU 空转）

### 1.4 不包含的内容

- 健康检查循环（Phase 2）
- 管理 API（Phase 2）
- 管理 UI（Phase 3）
- 模型聚合 `/v1/models`（Phase 4）
- 分组路由 `/:group/v1/*`（Phase 2）
- 请求日志（v2/Phase 5）

---

## 二、设计决策

以下为 Phase 1 的关键设计决策，每个决策标注置信度。

### D-P1-01：DB Schema 使用完整 v2 版本

**决策：** 一次性使用需求文档 v2 的最终版 schema，包含 `group`、`deleted_at`、`consecutive_success`、`health_check_path` 等 Phase 1 暂不使用的字段。

**理由：**
- SQLite `ALTER TABLE ADD COLUMN` 限制多（不能加 NOT NULL、DEFAULT 复杂值受限），事后 migration 成本高于初始建表
- 冗余字段仅占数十字节存储，无性能影响
- Phase 2 直接使用已有字段，无需 migration

**置信度：** [高：需求文档 v2 已确认 schema]

### D-P1-02：Phase 1 仅做 `/v1/*` 路由，group 路径预留

**决策：** 路由只处理 `POST /v1/chat/completions` 和 `POST /v1/embeddings`，不分 `/:group/v1/*`。但 DB 的 `group` 字段和 balancer 的 `group` 参数全部预留，balancer 调用时传 `'default'`。

**理由：**
- 最少变更原则：Phase 1 只需要验证"能转发"这一核心能力
- Phase 2 实现分组路由 `/:group/v1/*` 时，只需在 index.ts 加正则匹配，调用 balancer.select(parsedGroup) 即可
- group 参数已在 balancer 接口和 DB 查询中预留，无需改接口签名

**置信度：** [高：路线图明确的 Phase 1 范围]

### D-P1-03：index.ts 一体制（不拆 server.ts）

**决策：** `index.ts` 同时作为入口和 HTTP 路由分发，不拆分 `server.ts`。

**理由：**
- Phase 1 路由数量极少（~3 条），if-else 足够
- 5 个文件已经是最简结构，多加一层增加认知负载
- Phase 2 路由膨胀时可再拆分，届时 `index.ts` 变薄，`server.ts` 承载路由

**置信度：** [高：路线图结构明确对应 5 个文件]

### D-P1-04：轻量取消传播（方案 B）

**决策：** 实现请求取消传播，使用 3 行代码的轻量方案。

```typescript
const controller = new AbortController();
req.signal.addEventListener('abort', () => controller.abort(), { once: true });
const resp = await fetch(url, { ..., signal: controller.signal });
```

**推演过程：** 详见下文【取消传播推演】。

| 维度 | 方案 A：纯自动（0 行） | 方案 B：轻量手动（3 行）✅ | 方案 C：完整管道（15 行） |
|------|----------------------|--------------------------|------------------------|
| 代码量 | 0 | 3 行 | ~15 行 |
| 风险 | 依赖 Bun 自动 cancel 行为 | 极低（双重 cancel 无害） | 引入额外 TransformStream |
| 覆盖度 | 响应阶段可能 cancel | 请求+响应双覆盖 | 完全手动控制 |
| 回滚成本 | — | 删 3 行 | 重构 |

**否决方案 C 理由：** `TransformStream` 引入不必要的中间缓冲层，违背"零缓冲管道"的设计原则。

**置信度：** [高：基于 Web 标准分析 + 推演]

### D-P1-05：请求体/响应体零缓冲直通

**决策：** 流式和非流式响应统一用 `new Response(resp.body, { status, headers })`，不做分支处理。

**理由：**
- Bun 的 `fetch` 返回 `resp.body`（ReadableStream），直接传入 `new Response` 即可自动处理背压
- 不区分 `stream: true` 与否——上游响应 `Content-Type: text/event-stream` 时逐 chunk 转发，JSON 时一次性返回
- `req.body` 直接传给 `fetch` 的 body 参数，零缓冲

**置信度：** [高：Bun.fetch 文档 + 提案已验证]

### D-P1-06：加权轮询用简单概率法

**决策：** 不引入平滑加权轮询算法。

```typescript
function selectWeighted(upstreams: Upstream[]): Upstream {
  const total = upstreams.reduce((sum, u) => sum + u.weight, 0);
  let rand = Math.random() * total;
  for (const u of upstreams) {
    rand -= u.weight;
    if (rand <= 0) return u;
  }
  return upstreams[upstreams.length - 1];
}
```

**理由：**
- LLM 推理本身的延迟方差（秒级）远大于调度算法的峰谷（微秒级）
- 简单的随机选取已经足够均匀

**置信度：** [高：需求文档 D-03 已确认]

### D-P1-07：从 SQLite 实时读取（不缓存）

**决策：** 每次请求实时查询 `WHERE group=? AND healthy=1 AND is_active=1 AND deleted_at IS NULL`。

**理由：**
- upstream 数量不超过 50 条，查询开销 < 1ms
- 避免了缓存一致性问题

**置信度：** [高：需求文档 D-04 已确认]

---

## 三、取消传播推演（详细）

### 3.1 三种场景分析

#### 场景 A：请求体传输阶段断开

| 项目 | 内容 |
|------|------|
| 典型情况 | 客户端 POST 大请求体（如 embedding 大量文本），传输一半断开 |
| 自然行为 | `req.body` 底层 source 断开 → ReadableStream 进入 error ⇒ fetch 抛出异常 |
| 额外处理 | 无需干预，catch 块正常处理即可 |
| 结论 | ✅ 自动传播 |

#### 场景 B：非流式响应阶段断开

| 项目 | 内容 |
|------|------|
| 典型情况 | 客户端请求普通 JSON，响应体很小 |
| 自然行为 | 上游 fetch 已 resolve，响应已全部就绪；传输窗口极小（<10ms），客户端在此窗口断开的概率极低 |
| 额外处理 | 上游已完成处理，cancel 无意义 |
| 结论 | ✅ 无需处理 |

#### 场景 C：流式响应（SSE）阶段断开 ← 核心场景

| 项目 | 内容 |
|------|------|
| 典型情况 | 客户端 `POST { stream: true }`，正在逐 chunk 收 tokens，用户点停止/关页面 |
| 修复链 | `controller.abort()` ⇒ fetch 抛出 `AbortError` ⇒ 上游 TCP 连接关闭 ⇒ 上游停止推理 |
| 双重 cancel | 方案 B 的主动 abort + Bun 的 Response body 自动 cancel 可能同时触发——按 Web 标准，`ReadableStream.cancel()` 重复调用是 no-op，不报错 |
| 退化路径 | 如果 `req.signal` 不支持 abort 事件（早期 Bun 版本），监听器静默不触发，退化为方案 A（依赖 Bun 自动 cancel） |
| 结论 | ✅ 收益明确，成本极低 |

### 3.2 AbortError 处理

```typescript
try {
  const resp = await fetch(url, { signal: controller.signal, ... });
  return new Response(resp.body, { status: resp.status, headers: resp.headers });
} catch (err) {
  if (err.name === 'AbortError') {
    // 客户端已断开，返回任何 Response 都写不回 socket
    // 直接让函数自然结束，Bun 处理断开连接
    return new Response(null, { status: 502 });
  }
  // 其他错误（网络错误等）
  return new Response(
    JSON.stringify({ error: { message: 'Upstream error', type: 'proxy_error', code: 502 } }),
    { status: 502, headers: { 'content-type': 'application/json' } }
  );
}
```

**注意：** `AbortError` 分支返回的 Response 实际上不会被客户端收到（socket 已断），但 Bun.serve() 的 fetch handler 必须返回一个 Response 对象（TypeScript 类型要求）。返回 `null` 会导致 Bun 内部处理 socket 断开。

---

## 四、详细设计

### 4.1 文件结构

```
src/
├── types.ts         类型定义
├── db.ts            SQLite 初始化 + CRUD
├── balancer.ts      负载均衡选择器
├── proxy.ts         请求转发函数
└── index.ts         入口 + HTTP 路由
```

### 4.2 types.ts

基于需求文档 v2 完整 schema 定义：

```typescript
export type Upstream = {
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
```

### 4.3 db.ts

**建表 SQL**（完整 v2 schema，含 proxy_logs）：

```sql
CREATE TABLE IF NOT EXISTS upstreams (
    id                  TEXT PRIMARY KEY,
    name                TEXT NOT NULL,
    `group`             TEXT NOT NULL DEFAULT 'default',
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

CREATE TABLE IF NOT EXISTS proxy_logs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    upstream_id TEXT,
    model       TEXT,
    status      INTEGER,
    duration_ms INTEGER,
    created_at  TEXT DEFAULT (datetime('now'))
);
```

**DB 配置：** `PRAGMA journal_mode = WAL;` + `PRAGMA busy_timeout = 5000;`

**Phase 1 需要暴露的方法：**

```typescript
function initDb(): void;                    // 建表 + PRAGMA，应用启动时调用
function listHealthyUpstreams(group: string): Upstream[];  // balancer 调用
```

> `listHealthyUpstreams` 查询条件：`WHERE group=? AND healthy=1 AND is_active=1 AND deleted_at IS NULL ORDER BY priority DESC`

### 4.4 balancer.ts

```typescript
export function selectUpstream(group: string): Upstream | null;
```

算法流程：

```
1. 调用 listHealthyUpstreams(group)
2. 结果为空 → return null（index.ts 据此返回 503）
3. 按 priority DESC 分组
4. 取最高 priority 组的 upstreams
5. 简单加权轮询（random weight selection）选一个
6. return 选中的 upstream
```

### 4.5 proxy.ts

```typescript
export async function forwardRequest(
  req: Request,
  upstream: Upstream
): Promise<Response>;
```

处理流程：

```
1. 构建上游 URL
   └─ upstream.base_url + req.url 的 path+query（保留原始路径）

2. 构建请求头
   ├─ 复制原始 headers（filter 掉 `host` 等 hop-by-hop headers）
   ├─ 若 upstream.api_key 有值 → 覆盖 Authorization
   └─ 若上游无 api_key → 透传客户端 Authorization

3. 创建取消传播控制器
   ├─ const controller = new AbortController()
   ├─ req.signal.addEventListener('abort', → controller.abort(), { once: true })
   └─ 超时：AbortSignal.timeout(60000) + controller.signal 组合

4. 发起 fetch
   ├─ method: req.method
   ├─ headers: 构建的 headers
   ├─ body: req.body（GET/HEAD 时不传 body）
   └─ signal: controller.signal

5. 返回响应
   ├─ 成功 → new Response(resp.body, { status: resp.status, headers: resp.headers })
   ├─ AbortError → 自然结束（return null Response）
   └─ 其他错误 → 502 含错误信息
```

**Header 透传规则：**

| Header | 处理 |
|--------|------|
| `Authorization` | 透传或覆盖（见上述逻辑） |
| `Content-Type` | 透传 |
| `Accept` | 透传 |
| `host` | 移除（由 fetch 自动设置） |
| `content-length` | 移除（Bun 自动处理） |
| `transfer-encoding` | 移除（Bun 自动处理） |
| `connection` | 移除（hop-by-hop） |
| `keep-alive` | 移除（hop-by-hop） |

### 4.6 index.ts

```typescript
const PORT = parseInt(process.env.PORT || '8000');

// 启动时初始化数据库
initDb();

Bun.serve({
  port: PORT,
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);

    // ── Phase 2 预留：管理 API 路由 ──
    // if (url.pathname.startsWith(ADMIN_PATH)) { ... }

    // ── Phase 2 预留：分组路由 ──
    // const groupMatch = url.pathname.match(/^\/([a-zA-Z0-9_-]+)\/v1\//);
    // if (groupMatch) { return handleGroupRoute(req, groupMatch[1]); }

    // ── Phase 1：代理路由 ──
    if (url.pathname.startsWith('/v1/')) {
      const upstream = selectUpstream('default');
      if (!upstream) {
        return new Response(
          JSON.stringify({ error: { message: 'No healthy upstream', type: 'server_error', code: 503 } }),
          { status: 503, headers: { 'content-type': 'application/json' } }
        );
      }
      return await forwardRequest(req, upstream);
    }

    return new Response('Not Found', { status: 404 });
  },
});

console.log(`↑ LLM Upstream Proxy running on http://localhost:${PORT}`);
```

---

## 五、实施步骤

### 步骤说明

建议按以下顺序逐个文件实现，每个文件完成后可 `bun run` 验证语法。

| 步骤 | 文件 | 内容 | 验证方法 |
|------|------|------|---------|
| 1 | `src/types.ts` | Upstream 类型定义 | — |
| 2 | `src/db.ts` | 建表 + listHealthyUpstreams | `bun run src/db.ts` 检查文件创建 |
| 3 | `src/balancer.ts` | 加权轮询 | 在文件底部加测试代码打印选择结果 |
| 4 | `src/proxy.ts` | 转发 + 取消传播 + 超时 | 配合步骤 6 端到端验证 |
| 5 | `src/index.ts` | 路由 + 启动 | `bun run index.ts` |
| 6 | 手动验证 | 写入 seed 数据，curl 测试 | 见下节 |

### Upstream 数据初始化

Phase 1 无管理 API，通过临时 seed 脚本写入初始数据：

```typescript
// scripts/seed.ts — 临时文件，验证后可删除
import { initDb, getDb } from '../src/db';

initDb();
const db = getDb();

// 写入一个测试 upstream（这里用公共 API 仅供验证转发能力）
db.run(
  `INSERT OR IGNORE INTO upstreams (id, name, group, base_url) VALUES (?, ?, ?, ?)`,
  ['test-openai', 'OpenAI Test', 'default', 'https://api.openai.com']
);

console.log('Seed data inserted.');
```

执行：`bun run scripts/seed.ts`

或者直接使用 `bun -e` 一行命令式插入：

```bash
bun -e "import{initDb,getDb}from'./src/db';initDb();getDb().run('INSERT INTO upstreams(id,name,\`group\`,base_url)VALUES(?,?,?,?)','u1','test','default','https://api.openai.com')"
```

**注意：** 写入的 upstream 默认 `healthy=0`（v2 schema 默认值）。要验证代理转发，需要手动设为 1 或等 Phase 2 的健康检查：

```bash
bun -e "import{getDb,initDb}from'./src/db';initDb();getDb().run('UPDATE upstreams SET healthy=1 WHERE id=?','u1')"
```

---

## 六、验证方案

### 6.1 手动验证步骤

```bash
# 1. 启动服务
bun run index.ts

# 2. 另一个终端写入 seed 数据
bun run scripts/seed.ts
bun -e "import{initDb,getDb}from'./src/db';initDb();getDb().run('UPDATE upstreams SET healthy=1 WHERE name=?','OpenAI Test')" 

# 3. 测试非流式请求
curl http://localhost:8000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-xxx" \
  -d '{"model":"gpt-3.5-turbo","messages":[{"role":"user","content":"hello"}]}'

# 预期：收到 upstream 的 JSON 响应（或 503）

# 4. 测试流式请求
curl http://localhost:8000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-xxx" \
  -d '{"model":"gpt-3.5-turbo","messages":[{"role":"user","content":"count 1 to 5"}],"stream":true}'

# 预期：收到 SSE 分块响应

# 5. 测试 503（无健康 upstream）
bun -e "import{initDb,getDb}from'./src/db';initDb();getDb().run('UPDATE upstreams SET healthy=0')"
curl http://localhost:8000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-3.5-turbo","messages":[{"role":"user","content":"hi"}]}'

# 预期：{"error":{"message":"No healthy upstream","type":"server_error","code":503}}
```

### 6.2 取消传播验证（手动）

```bash
# 用一个响应慢的 upstream，请求 stream=true，中途 Ctrl+C
curl http://localhost:8000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-xxx" \
  -d '{"model":"slow-model","messages":[{"role":"user","content":"write a very long story"}],"stream":true}'

# 按 Ctrl+C → 观察服务端日志是否提示上游连接取消
# 注意：验证取消传播需要 upstream 的真实行为，或用 mock 模拟
```

### 6.3 边界场景

| 场景 | 预期行为 | 验证方法 |
|------|---------|---------|
| 无任何 upstream | 503 | 清空 DB 后请求 |
| upstream 不健康 | 503 | 设置 healthy=0 |
| upstream 被禁用 | 503 | 设置 is_active=0 |
| 无效 URL | 502 | 设置 base_url 为不存在的地址 |
| 超时 | 502 | 设置 base_url 为不会响应的地址，等待 60s |

---

## 七、风险与注意事项

| 风险 | 影响 | 缓解 |
|------|------|------|
| `req.signal` 在早期 Bun 版本不支持 abort 事件 | 取消传播退化为纯自动 | 代码已兼容退化路径，无 crash 风险 |
| Seed 脚本中 upstream 默认 healthy=0 | 首次验证出现 503（新手困惑） | 在验证步骤中明确说明需手动设置 healthy=1 |
| 使用真实上游 API 验证时可能消耗 tokens | 产生少量费用 | 建议先用内网测试 upstream 或 mock |
| 非流式请求也可能触发取消传播的 AbortController | 无影响 | `addEventListener` 只在断开时触发，不产生额外开销 |

---

## 八、参考来源

- `docs/1-详细需求记录.md` — 详细需求 v2（需求规格、数据模型、设计决策）
- `docs/2-路线图.md` — 路线图（Phase 划分、交付物清单）
- `docs/3-group-api-key设计.md` — Group API Key 设计（三层认证结构参考）
- `docs/LLM-Upstream-Proxy-Proposal.md` — 初始提案（技术选型背景）
- AGENTS.md / 项目级 AGENTS.md — 编码规范、文档规范
