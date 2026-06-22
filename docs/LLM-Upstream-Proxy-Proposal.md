# LLM Upstream Proxy — Bun + SQLite 提案

> 多台 AutoDL 主机（OpenAI 兼容接口）聚合为单个 URL，自动检测上游存活，提供管理 API。

---

## 一、问题

- N 台 AutoDL 实例，每台跑一个 OpenAI 兼容 LLM 服务（`llama.cpp` / `vllm` / `xinference` 等）
- 部分机器可能未开机、GPU 没租到、服务挂了
- 需要对外暴露 **一个稳定 URL**，请求自动路由到健康的上游
- 需要能手动注册/删除 upstream、查看状态

---

## 二、为什么 Bun + SQLite

### Bun
- **流式转发极其自然**：`fetch` 返回 `Response.body` 是 `ReadableStream`，直接 `pipeTo()` 到出站 `WritableStream`，不需要第三方库
- **原生 TypeScript**，零配置，你本身就是 TS 主力
- **单文件入口**，`bun run server.ts` 就能跑
- `bun build --compile` 可以打二进制，部署到没装 Bun 的机器也不怕
- 性能：底层 C++（uWebSockets）核心 IO，相比 Node.js 甚至更快

### SQLite（better-sqlite3 Bun 原生绑定）
- **0 运维**：一个文件存所有 upstream 信息，适合 AutoDL 这种临时/动态环境
- **不需要 PostgreSQL/MySQL 守护进程**，部署减负
- **Bun 原生支持**：`bun:sqlite` 包无需安装额外 native 模块，比 node 版 better-sqlite3 更顺
- 数据量极其小（几十个 upstream），SQLite 毫无压力

### 对比 Python
Python 在这个场景的短板：
| 维度 | Bun | Python |
|------|-----|--------|
| SSE 流式转发 | `resp.body.pipeTo(writable)` 一行 | httpx + StreamingResponse 容易丢 chunk |
| 并发流 | 无 GIL，C++ 事件循环 | GIL + asyncio，高并发流下 event loop 卡顿 |
| 部署 | 一个文件，或单二进制 | 需要 venv + requirements.txt + uvicorn/gunicorn |
| 开发体验 | 类型推断强，`bun --watch` 热重载 | 类型弱（除非 pyright） |

Bun 能 cover 的地方不需要上 Rust 的模板代码和 trait 体操。

---

## 三、架构

```
              ┌──────────────────┐
              │   客户端          │
              │ (Cherry Studio /  │
              │  OpenCat / curl) │
              └────────┬─────────┘
                       │ POST /v1/chat/completions
                       ▼
              ┌──────────────────┐
              │  Bun 代理服务     │ ◄── port 8000
              │  (server.ts)     │
              └──┬────┬────┬─────┘
                 │    │    │
          ┌──────┘    │    └──────────┐
          ▼           ▼               ▼
     ┌────────┐ ┌────────┐     ┌──────────┐
     │AutoDL-1 │ │AutoDL-2 │ ... │AutoDL-N  │
     │ :8000   │ │ :8000   │     │ :8000    │
     └────────┘ └────────┘     └──────────┘
          │
          ▼
     ┌──────────┐
     │ SQLite   │
     │upstreams.db│
     └──────────┘
```

---

## 四、数据模型

```sql
-- upstreams.db

CREATE TABLE upstreams (
    id          TEXT PRIMARY KEY,       -- "autodl-1", 手动指定或自动生成 uuid
    name        TEXT NOT NULL,          -- 可读名称
    base_url    TEXT NOT NULL UNIQUE,   -- "http://10.0.0.1:8000"
    api_key     TEXT DEFAULT '',        -- 上游自己的 API key（如有）
    weight      INTEGER DEFAULT 1,      -- 负载权重
    is_active   INTEGER DEFAULT 1,      -- 管理员手动启用/禁用
    healthy     INTEGER DEFAULT 1,      -- 健康检查结果
    priority    INTEGER DEFAULT 0,      -- 路由优先级（高优先用）
    last_health_check TEXT,             -- ISO8601
    last_error   TEXT DEFAULT '',       -- 最近一次错误信息
    created_at  TEXT DEFAULT (datetime('now')),
    updated_at  TEXT DEFAULT (datetime('now'))
);

-- 路由历史（可选，调试用）
CREATE TABLE proxy_logs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    upstream_id TEXT,
    model       TEXT,                   -- 请求的 model 字段
    status      INTEGER,                -- 响应状态码
    duration_ms INTEGER,
    created_at  TEXT DEFAULT (datetime('now'))
);
```

---

## 五、API 设计

### 5.1 代理接口（负载均衡）

```
POST /v1/chat/completions    → 转发到健康 upstream
POST /v1/embeddings           → 转发到健康 upstream
GET  /v1/models               → 汇总所有 upstream 的模型
```

路由逻辑：

1. 从 SQLite 读取 `healthy = 1 AND is_active = 1` 的 upstream
2. 按 `priority DESC` 排序（相同 priority 按 `weight` 加权轮询）
3. 如果所有 upstream `healthy = 0`，返回 `503 Service Unavailable`

SSE 流式转发的关键代码（伪）：

```typescript
async function proxyToUpstream(req: Request, upstream: string): Promise<Response> {
  const url = upstream + req.url.replace(/^.*\/\/[^/]+/, '')
  const resp = await fetch(url, {
    method: req.method,
    headers: downstreamHeaders(req.headers),
    body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body,
  })
  return new Response(resp.body, {
    status: resp.status,
    headers: resp.headers,
  })
}
```

### 5.2 管理 API

```
# 注册 upstream
POST /admin/upstreams
{
  "name": "autodl-4090-1",
  "base_url": "http://10.0.0.1:8000",
  "api_key": "",           // 可选
  "weight": 2,             // 可选，默认 1
  "priority": 0            // 可选，默认 0
}

# 列出所有 upstream（含状态）
GET /admin/upstreams
→ [{ id, name, base_url, healthy, is_active, last_health_check, last_error, ... }]

# 查看单个 upstream
GET /admin/upstreams/:id

# 启用/禁用（手动控制路由）
PATCH /admin/upstreams/:id
{ "is_active": false }

# 删除 upstream
DELETE /admin/upstreams/:id

# 立即触发一次健康检查
POST /admin/upstreams/:id/check

# 健康检查总览
GET /admin/health
→ { total: 5, healthy: 3, unhealthy: 2 }
```

---

## 六、健康检查策略

### 主动检查（核心）

```
定时器：每 15 秒扫一遍所有 upstream
检查方式：GET /v1/models（或 /health），期望 200
超时：5 秒
失败处理：标记 healthy=0，记录 last_error
恢复检测：每 30 秒重新检查不健康的 upstream，恢复后标记 healthy=1
```

### 被动检查（辅助）

```
请求转发失败（connect refused / timeout / 非 2xx/3xx）→ 立即标记 healthy=0
请求成功后 → 重置失败计数，但不一定立即标记为健康（避免抖动）
```

---

## 七、项目结构

```
llm-proxy/
├── src/
│   ├── server.ts          # 主入口，HTTP server + 路由
│   ├── proxy.ts           # 请求转发 + SSE 管道
│   ├── balancer.ts        # 加权轮询/优先级选择
│   ├── health.ts          # 健康检查循环
│   ├── db.ts              # SQLite 初始化 + CRUD
│   ├── admin.ts           # 管理 API routes
│   ├── models.ts          # /v1/models 聚合
│   └── types.ts           # 类型定义
├── migrations/
│   └── 001_init.sql       # 建表 SQL
├── package.json
├── tsconfig.json
└── README.md
```

---

## 八、部署（AutoDL）

```bash
# 安装 Bun（如果镜像没有）
curl -fsSL https://bun.sh/install | bash

# 运行
bun run src/server.ts

# 或者编译为二进制，丢到 autodl-tmp 下
bun build --compile src/server.ts --outfile llm-proxy
./llm-proxy

# 端口默认 8000，可通过环境变量 PORT=9000 覆盖
```

生产化简单方案：

```bash
# 用 nohup / tmux 保活
nohup ./llm-proxy > proxy.log 2>&1 &

# 或者写一个 systemd 单元（如果 AutoDL 支持）
```

---

## 九、边界与陷阱

| 问题 | 方案 |
|------|------|
| **SSE 流背压** | Bun 的 `ReadableStream.pipeTo()` 支持 backpressure，不需要手动控制 |
| **请求体太大** | `req.body` 直接管道，不缓冲到内存 |
| **upstream 恢复抖动** | 健康检查连续 3 次成功才标记 healthy=1 |
| **API key 透传** | 默认透传客户端的 `Authorization` header；可配置覆盖 |
| **并发控制** | `max_concurrent` 限制单 upstream 的并发请求数 |
| **SQLite 写锁** | 健康检查和手动管理可能并发写，用 WAL 模式 + `busy_timeout` |
| **模型名冲突** | `GET /v1/models` 汇总时标记来源（如 `model@upstream_name`） |
| **管理 API 鉴权** | 加简单的静态 token 防止外部乱操作 |

---

## 十、后续可加

- **请求日志**到 SQLite，用于监控和 debug
- **Prometheus metrics** （`/metrics` 端点）
- **按模型名路由**：不同 upstream 跑不同模型，`model` 字段匹配
- **滑动窗口熔断**：5 分钟内错误率 > 50% 自动熔断
- **Web UI**：Elysia/Hono 顺手丢个 Hono 的 html 端点做状态面板

---

## 十一、为什么不是 …

### 不是 Rust
Rust 在这件事上性能过剩。瓶颈在 LLM 推理的延迟（秒级），不在代理层（微秒级）。Bun 的 IO 已经够用，开发效率高出很多。

### 不是 Nginx + upstream_check 模块
1. 需要第三方模块编译，AutoDL 环境麻烦
2. 管理 upstream 需要动态 reload 或 `ngx_http_dyups_module`，远不如一个管理 API 方便
3. 无法按模型名路由（除非 lua 脚本）

### 不是 Envoy
项目体积太大，AutoDL 上没必要。

---

**结论**：Bun + SQLite 是这套需求下投入产出比最高的方案。
