# Phase 4：打磨实施方案

> 产品化就绪——模型聚合、测试覆盖、部署文档、二进制验证、README 重写。

---

## 修订记录

| 日期 | 版本 | 内容 |
|------|------|------|
| 2026-06-24 | v1 | 初始版本，基于需求文档 + 路线图 + 代码库现状分析 |

---

## 一、背景与目标

### 1.1 范围

Phase 4 是 **Upstream Cluster** 的第四里程碑，也是 v1 的最后一个功能阶段。在 Phase 1~3 完成核心代理、健康检查、管理 API、管理 UI 的基础上，弥补剩余的"产品化就绪"缺口：

| 缺口 | 当前状态 | Phase 4 解决 |
|------|---------|-------------|
| `/v1/models` 聚合 | `GET /v1/models` 返回 405（路由仅接受 POST） | 新增 `src/models.ts`，聚合所有健康 upstream 的模型列表 |
| **自动化测试** | 无任何测试文件 | 单元测试（核心逻辑）+ 集成测试（端到端） |
| **打包为单二进制** | `bun build --compile` 未验证 | 添加 build 配置，验证二进制构建 + 内嵌静态资源 |
| **部署文档** | 无 | `DEPLOY.md`：环境变量清单、部署步骤、构建说明 |
| **README** | 模板内容 | 完整项目文档：功能、快速开始、配置、API 概览 |
| **环境变量** | 代码中散落定义 | 集中到 `DEPLOY.md` 和 `index.ts` 顶部 |
| **启动自检** | 启动后立即监听，后台跑健康检查 | 可选的启动等待策略（env 控制） |

### 1.2 交付物

| 模块 | 文件 | 职责 | 操作 |
|------|------|------|------|
| 模型聚合 | `src/models.ts` | `/v1/models` 聚合、去重、来源标记、容错、缓存 | 新建 |
| 单元测试 | `src/balancer.test.ts` | 加权轮询、优先级排序、空列表 | 新建 |
| 单元测试 | `src/db.test.ts` | CRUD、健康状态、组管理 | 新建 |
| 单元测试 | `src/health.test.ts` | 检查逻辑（mock fetch）、恢复门限、手动检查 | 新建 |
| 单元测试 | `src/proxy.test.ts` | Header 过滤、取消传播 | 新建 |
| 单元测试 | `src/models.test.ts` | 聚合逻辑、冲突标记、缓存 | 新建 |
| 集成测试 | `tests/proxy.test.ts` | 端到端代理 + 管理 API | 新建 |
| 入口更新 | `index.ts` | `/v1/models` GET 路由、可选启动自检 | 改造 |
| 部署文档 | `DEPLOY.md` | 环境变量、部署步骤、构建说明 | 新建 |
| README | `README.md` | 项目功能概览、快速开始、配置 | 重写 |

### 1.3 版本标记

Phase 4 是 v1 的最后一个功能阶段。所有功能完成后建议执行：

```bash
git tag -a v1.0.0 -m "v1.0.0: 完整功能版本 — 代理、健康检查、管理 API/UI、模型聚合"
```

后续的 Phase 5（可观测性增强）或 v1 补丁（bug 修复）应使用 `v1.1.0`、`v1.0.1` 等语义化版本号。

### 1.4 成功标准

- [ ] `GET /v1/models` 返回聚合后的模型列表（去重 + 冲突标记）
- [ ] `GET /llama/v1/models` 按组聚合，互不干扰
- [ ] 单个 upstream 的 `/v1/models` 挂了不影响整体结果
- [ ] 模型列表缓存 30 秒内重复请求不触发上游查询
- [ ] `bun test` 全部通过（含单元测试 + 集成测试）
- [ ] `bun build --compile --outfile llm-proxy index.ts` 成功产出单二进制
- [ ] 构建后的 `./llm-proxy` 直接启动，所有功能正常（含管理 UI 页面）
- [ ] `kill -TERM <pid>` 优雅退出（回归验证）
- [ ] `DEPLOY.md` 覆盖所有环境变量及部署场景
- [ ] `README.md` 覆盖项目概述、快速开始、配置参考

### 1.5 不包含的内容

- Prometheus `/metrics` 端点（Phase 5）
- 请求日志面板（Phase 5）
- 滑动窗口熔断（Phase 5）
- 按模型名路由（Phase 5 候选）
- Webhook 通知（Phase 5 候选）
- HTTPS 支持（Phase 5 候选）
- `ADMIN_PATH` 可配置前缀（Phase 5 或按需）

---

## 二、设计决策

### D-P4-01：模型聚合缓存策略

**决策：** 按 group 分别缓存模型列表，TTL 30 秒，使用模块级 `Map<string, { data, expiry }>`。

```typescript
const cache = new Map<string, { data: ModelResponse; expiry: number }>();
const CACHE_TTL = 30_000;
```

**理由：**
- 模型列表变化极不频繁（部署时固定），30s TTL 足够新鲜
- Map 实现 < 20 行，零依赖
- 按 group 缓存避免不同组相互污染
- 缓存失效简单（仅检查 `Date.now() > expiry`），无需 LRU 或主动淘汰

**置信度：** [高：常见缓存模式，适应该场景规模]

### D-P4-02：模型来源标记策略

**决策：** 仅当不同 upstream 返回的模型名冲突时，追加 `@upstream_name` 后缀。

```typescript
// 模型名冲突时标记来源
if (seenModels.has(model.id)) {
  model.id = `${model.id}@${upstream.name}`;
} else {
  seenModels.add(model.id);
}
```

**理由：**
- 大部分场景下模型名不会冲突（同一批机器部署相同模型）
- 只冲突时标记减少视觉噪音，不强制加后缀
- 客户端可感知哪个 upstream 提供了该模型（用于调试）

**置信度：** [高：需求文档 M-02 已确认]

### D-P4-03：测试策略

**决策：** 混合测试架构——单元测试紧邻源码（`src/*.test.ts`），集成测试在 `tests/` 目录。

```
src/
├── balancer.test.ts    # 单元测试：纯函数，内存 SQLite
├── db.test.ts          # 单元测试：:memory: SQLite
├── health.test.ts      # 单元测试：mock fetch
├── proxy.test.ts       # 单元测试：mock fetch
├── models.test.ts      # 单元测试：mock upstream
└── ...
tests/
└── proxy.test.ts       # 集成测试：启动真实 Bun.serve() + mock upstream HTTP
```

**理由：**
- `bun test` 自动发现 `*.test.ts` 文件，无需配置
- 单元测试用 mock 隔离依赖，快速可靠
- 集成测试用真实 HTTP 链路，验证端到端行为
- 不引入测试框架——`bun:test` 内置 `describe`、`it`、`expect`、`mock`

**⚠️ `:memory:` 数据库测试约束：**

`db.ts` 的 `DB_PATH` 在模块首次加载时从 `process.env.DB_PATH` 读取，之后不再变化（模块缓存）。这意味着：
- `process.env.DB_PATH = ':memory:'` 必须在**第一次 import `db.ts` 之前**设置
- 如果多个测试文件并行执行，它们共享同一个 `db.ts` 模块实例，不能各自拥有独立的 `:memory:` 数据库
- `bun test` 默认以文件为粒度并行，因此每个测试文件应在文件顶层（非 `describe` 内）尽早设置 `process.env.DB_PATH`

```typescript
// 每个测试文件顶部：
process.env.DB_PATH = ':memory:';
// 然后再 import：
import { initDb, getDb } from './db';
```

> 如果发现 `:memory:` 模式在并行测试中出现竞态，可改用临时文件路径 + 每次 `beforeAll` 重建表来隔离。

**单元测试 mock 策略：**

| 模块 | Mock 方式 |
|------|-----------|
| `db.ts` | `initDb()` + `getDb()` 配合 `:memory:` 数据库，每次测试前重建 |
| `health.ts` | `checkUpstream(upstream, fetchFn)` 的 `fetchFn` 参数注入 mock |
| `proxy.ts` | **双模式**：header 过滤测试用 `Bun.serve()` 启动本地 mock 服务（随机端口）；超时/取消测试用不可达地址（`http://localhost:0`） |
| `balancer.ts` | 依赖 `db.ts`，通过 `:memory:` 注入测试数据 |
| `models.ts` | mock fetch 返回预设模型列表 |

**置信度：** [高：Bun 内置测试工具 + 通用测试实践]

### D-P4-04：启动自检策略

**决策：** 保持当前行为不变（立即监听 + 后台跑第一轮健康检查），添加可选的 `STARTUP_CHECK_TIMEOUT` 环境变量。设此值时启动将**阻塞等待**所有 upstream 完成第一轮检查后再接受请求。

**理由：**
- 当前行为（立即监听）在开发环境体验好，启动零延迟
- 生产环境可能需要"就绪后再接受流量"的语义（K8s readiness probe）
- 通过环境变量控制，不增加默认启动延迟
- 实现量 ~15 行：`Promise.allSettled` 后 resolve

```typescript
const startupCheck = parseInt(process.env.STARTUP_CHECK_TIMEOUT || '0');
if (startupCheck > 0) {
  // 等待第一轮健康检查完成（带超时）
  await Promise.race([
    waitForFirstHealthCheck(),
    sleep(startupCheck),
  ]);
}
```

**置信度：** [中：功能价值明确但实现细节需验证。超时后的行为（部分检查未完成）需决定是继续监听还是退出]

### D-P4-05：二进制构建策略

**决策：** 使用 `bun build --compile --outfile llm-proxy index.ts` 构建单二进制，并配合 `--assets` 标志嵌入管理 UI 静态资源。

**理由：**
- `--compile` 输出包含 Bun 运行时，目标机器无需安装 Bun
- `--assets` 标志（Bun v1.2+）将指定目录嵌入编译产物，`Bun.file()` 运行时可直接访问
- 动态 `Bun.file(path.join(import.meta.dir, 'admin-ui/...'))` 在 `--assets` 模式下有保障

**验证步骤：**
```bash
# Bun v1.2+ 推荐方式（含 --assets 显式嵌入 admin-ui 目录）
bun build --compile --assets src/admin-ui --outfile llm-proxy index.ts

# 如果上述命令不支持 --assets，尝试 Bun v1.3+ 的 --resource 标志
bun build --compile --resource src/admin-ui --outfile llm-proxy index.ts
```

**兜底方案（三阶降级）：**

| 优先级 | 方案 | 命令 | 说明 |
|--------|------|------|------|
| A（首选） | `--assets` 标志 | `bun build --compile --assets src/admin-ui --outfile llm-proxy index.ts` | Bun v1.2+，将 admin-ui 目录显式嵌入 |
| B（备选） | 外部资源目录 | 构建时排除 UI，运行时同目录读取 | 部署时 `llm-proxy` 与 `src/admin-ui/` 同路径 |
| C（最终） | 全部内联 | 将 HTML/CSS/JS 硬编码到 admin-ui.ts 中 | 构建时写入 `__inline_assets.ts`，避免外部文件依赖 |

> **实现时注意：** 先尝试方案 A。如果 `--assets` 在目标 Bun 版本中不工作，回退到方案 B——二进制 + admin-ui 目录一起部署。方案 C 仅在前两者均不可行时启用。

**已知约束：**
- 编译产物 ~45-60MB（包含 Bun 运行时）
- `./llm-proxy` 不能跨操作系统（macOS 编译的不能在 Linux 跑）
- `DB_PATH` 需在运行时通过环境变量指定（默认 CWD 的 `./upstream.db`）

**置信度：** [低：Bun --assets 标志的行为需实际验证。文档明确支持编译时嵌入静态资源，但具体语法在各 Bun 版本间有差异]

### D-P4-06：环境变量文档组织

**决策：** 所有环境变量在 `DEPLOY.md` 的"环境变量参考"一节集中列出，同时在 `index.ts` 顶部集中声明。

**理由：**
- 目前环境变量分布在 `db.ts`、`health.ts`、`auth.ts`、`index.ts` 四个文件中
- 集中声明让开发者一目了然全部可配置项
- `DEPLOY.md` 和 `index.ts` 保持同步（代码即文档）

**置信度：** [高：运维文档最佳实践]

---

## 三、详细设计

### 3.1 文件结构

```
  src/
  ├── types.ts            (31 行)  不变
  ├── db.ts               (293 行) 不变
  ├── auth.ts             (186 行) 不变
  ├── health.ts           (76 行)  不变
+ ├── models.ts           (新增 ~80 行) 模型聚合
  ├── admin.ts            (315 行) 不变
  ├── admin-ui.ts         (310 行) 不变
  ├── balancer.ts         (22 行)  不变
  ├── proxy.ts            (108 行) 不变

+ ├── balancer.test.ts    (新增)
+ ├── db.test.ts          (新增)
+ ├── health.test.ts      (新增)
+ ├── proxy.test.ts       (新增)
+ ├── models.test.ts      (新增)

  ├── admin-ui/           (不变)
  └── index.ts            (163 行 → ~180 行) +/v1/models 路由 + 启动自检

  tests/
+ └── proxy.test.ts       (新增) 集成测试

  scripts/
  ├── seed.ts             (不变)
  └── mock-upstream.ts    (改造) +/v1/models 返回模拟模型数据（至少 2 个模型名）

+ DEPLOY.md               (新增)
  README.md               (重写)
```

预计新增约 **250 行代码**（models.ts + index.ts 改造），**~400 行测试代码**。

### 3.2 models.ts — 模型聚合

#### 3.2.1 核心接口

```typescript
export async function getAggregatedModels(group: string): Promise<Response>;
```

#### 3.2.2 聚合流程

```
1. 检查缓存：cache.get(`models:${group}`)
   ├── 命中且未过期 → 直接返回缓存的 Response
   └── 未命中 → 继续

2. 从 DB 获取该组所有健康 upstream
   ├── group 不存在 → 返回 404 {"error": {...}}
   └── 无健康 upstream → 返回空列表 {"object":"list","data":[]}

3. 并发请求所有健康 upstream 的 GET /v1/models
   ├── 使用 AbortSignal.timeout(5000) 超时
   └── Promise.allSettled 并发，单个失败不影响整体

4. 合并与去重
   ├── 所有成功响应的 data 数组合并
   ├── 按 model.id 去重（Set）
   └── 冲突时第二个及之后添加 @upstream_name 后缀

5. 缓存结果（TTL 30 秒）

6. 返回 {"object":"list","data": [...]}
```

#### 3.2.3 缓存实现

```typescript
import type { Upstream } from './types';
import { listHealthyUpstreams } from './db';

type CachedEntry = {
  data: ModelDTO[];
  expiry: number;
};

const cache = new Map<string, CachedEntry>();
const CACHE_TTL = 30_000; // 30 秒

type ModelDTO = {
  id: string;
  object: string;
  created: number;
  owned_by: string;
};

export async function getAggregatedModels(group: string): Promise<Response> {
  const cacheKey = `models:${group}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() < cached.expiry) {
    return modelsResponse(cached.data);
  }

  const upstreams = listHealthyUpstreams(group);
  if (upstreams.length === 0) {
    return modelsResponse([]);
  }

  const results = await Promise.allSettled(
    upstreams.map(u => fetchUpstreamModels(u)),
  );

  const merged = mergeModels(results, upstreams);
  cache.set(cacheKey, { data: merged, expiry: Date.now() + CACHE_TTL });
  return modelsResponse(merged);
}

// 健康状态变化时由 health.ts 调用，立即清除对应组的缓存
// ponytail: 最小接口——只清除指定组的缓存，不清整个 cache
export function invalidateGroupCache(group: string): void {
  cache.delete(`models:${group}`);
}

function modelsResponse(data: ModelDTO[]): Response {
  return new Response(JSON.stringify({ object: 'list', data }), {
    headers: { 'content-type': 'application/json' },
  });
}
```

#### 3.2.4 上游模型请求

```typescript
async function fetchUpstreamModels(upstream: Upstream): Promise<ModelDTO[]> {
  const url = new URL('/v1/models', upstream.base_url);
  const headers = new Headers();
  if (upstream.api_key) {
    headers.set('authorization', `Bearer ${upstream.api_key}`);
  }

  const resp = await fetch(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(5_000),
  });

  if (!resp.ok) return [];

  const body = await resp.json() as { data?: ModelDTO[] };
  return body.data ?? [];
}

**OpenAI `/v1/models` 响应格式参考（用于 mock 和测试）：**
```json
{
  "object": "list",
  "data": [
    {"id": "qwen2.5-7b",  "object": "model", "created": 1700000000, "owned_by": "system"},
    {"id": "qwen2.5-72b", "object": "model", "created": 1700000001, "owned_by": "system"}
  ]
}
```
> 注意：mock upstream 应至少返回 2 个不同的模型名，且不同 mock 实例应有一些**相同**模型名（用于测试去重）和至少一个**不同**模型名（用于测试合并）。
> 推荐方案：mock-1 返回 `["qwen-7b", "qwen-72b"]`，mock-2 返回 `["qwen-7b", "llama-3"]`——`qwen-7b` 会产生冲突标记，`qwen-72b` 和 `llama-3` 各自独立。

#### 3.2.5 合并去重逻辑

```typescript
function mergeModels(
  results: PromiseSettledResult<ModelDTO[]>[],
  upstreams: Upstream[],
): ModelDTO[] {
  const seen = new Set<string>();
  const merged: ModelDTO[] = [];

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === 'rejected') continue;

    const upstream = upstreams[i]!;
    for (const model of result.value) {
      if (seen.has(model.id)) {
        // 冲突标记：model@upstream_name
        // sanitize upstream.name：只保留字母数字下划线，避免特殊字符污染模型 ID
        const safeName = upstream.name.replace(/[^a-zA-Z0-9_-]/g, '_');
        const taggedId = `${model.id}@${safeName}`;
        merged.push({ ...model, id: taggedId });
      } else {
        seen.add(model.id);
        merged.push(model);
      }
    }
  }

  return merged;
}
```

**去重语义说明：**
- `mergeModels` 按 `model.id` 去重，**第一次出现的模型保留原始元数据**（`owned_by`、`created`、`object`）
- 同名模型第二次及以后出现时，追加 `@upstream_name` 后缀，**保留该实例自身的元数据**
- 这意味着客户端看到冲突标记的模型时，其 `owned_by` 可能不同于无后缀版本
- 例如：上游 A 和 B 都有 `qwen-7b`，结果是 `[ { id: "qwen-7b", owned_by: "A" }, { id: "qwen-7b@B", owned_by: "B" } ]`

**容错说明：**
- 单个 upstream 超时或返回非 200 → `fetchUpstreamModels` 返回空数组，不影响整体
- 所有 upstream 都挂了 → 返回空列表 `{ object: 'list', data: [] }`
- upstream 返回的 JSON 不包含 `data` 字段 → 返回空数组

### 3.3 index.ts — 路由改造

#### 3.3.1 `/v1/models` GET 路由

在 `handleGroupRoute` 中增加 GET 方法支持（当前仅支持 POST）。路由分发逻辑：

```typescript
// 在 handleGroupRoute 中：
if (req.method === 'GET') {
  // 仅匹配 /v1/models 和 /:group/v1/models 的精确路径
  // 注意：不要用 endsWith('/models')——会误配 /v1/something/models 等路径
  if (url.pathname.endsWith('/v1/models')) {
    return await getAggregatedModels(groupName);
  }
  return methodNotAllowedJson();
}

if (req.method !== 'POST') {
  return methodNotAllowedJson();
}
```

#### 3.3.2 分组路由模式变化

现有正则 `^/([a-zA-Z0-9_-]+)/v1/` 已经匹配 `/:group/v1/models`，无需修改正则。需要调整的是 `handleGroupRoute` 中的 method 校验逻辑。

**路由匹配验证：**

| 请求路径 | groupMatch | endsWith('/v1/models') | 结果 |
|---------|-----------|----------------------|------|
| `GET /v1/models` | 无 → default 组 | ✅ | 走模型聚合 |
| `GET /llama/v1/models` | llama | ✅ | 走模型聚合 |
| `GET /v1/chat/completions` | 无 → default 组 | ❌ | 返回 405 |
| `GET /v1/something/models` | 无 → default 组 | ❌ | 返回 405（`/v1/something/models` 不以 `/v1/models` 结尾） |
| `GET /llama/v1/embeddings` | llama | ❌ | 返回 405 |

#### 3.3.3 可选启动自检

```typescript
const STARTUP_CHECK_TIMEOUT = parseInt(process.env.STARTUP_CHECK_TIMEOUT || '0');

async function main() {
  // ... 初始化 DB、迁移、加载 UI 资源、启动健康检查 ...

  if (STARTUP_CHECK_TIMEOUT > 0) {
    // 阻塞等待第一轮健康检查完成
    await waitForHealthy(STARTUP_CHECK_TIMEOUT);
  }

  const server = Bun.serve({ ... });
  // ...
}
```

启动自检的具体实现：

**在 `health.ts` 中新增：**

```typescript
// 暴露一个在首次健康检查循环完成时 resolve 的 Promise
let resolveFirstCheck: () => void;
export const firstCheckDone: Promise<void> = new Promise(resolve => {
  resolveFirstCheck = resolve;
});
export let firstCheckResolved = false;

export function startHealthCheckLoop(): void {
  resetAllConsecutiveSuccess();

  const runOnce = async () => {
    try {
      const upstreams = listAllActiveUpstreams();
      await Promise.allSettled(upstreams.map(u => checkUpstream(u)));
    } catch (err) {
      console.error('Health check cycle error:', err);
    }

    // 首次循环完成 → resolve firstCheckDone
    if (resolveFirstCheck) {
      firstCheckResolved = true;
      resolveFirstCheck();
      resolveFirstCheck = undefined as any; // 只 resolve 一次
    }

    setTimeout(runOnce, INTERVAL);
  };

  runOnce();
}
```

**在 `index.ts` 中使用：**

```typescript
import { startHealthCheckLoop, firstCheckDone, firstCheckResolved } from './src/health';

async function main() {
  // ... 初始化 DB、迁移、加载 UI 资源 ...
  startHealthCheckLoop();

  const startupTimeout = parseInt(process.env.STARTUP_CHECK_TIMEOUT || '0');
  if (startupTimeout > 0) {
    // 阻塞等待第一轮健康检查完成（或超时降级）
    await Promise.race([
      firstCheckDone,
      new Promise(resolve => setTimeout(resolve, startupTimeout)),
    ]);
    if (firstCheckResolved) {
      console.log(`Startup self-check completed`);
    } else {
      console.log(`Startup self-check timed out after ${startupTimeout}ms, proceeding anyway`);
    }
  }

  const server = Bun.serve({ port: PORT, fetch: handleRequest });
  // ...
}
```

#### 3.3.4 缓存失效集成

`invalidateGroupCache` 导出后，需要在 `health.ts` 的 `checkUpstream` 中接入——当健康状态从健康变为不健康、或不健康变为健康时，立即清除对应组的模型缓存。

**在 `health.ts` 的 `checkUpstream` 中添加：**

```typescript
import { invalidateGroupCache } from './models';

export async function checkUpstream(
  upstream: Upstream,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const url = new URL(upstream.health_check_path || '/v1/models', upstream.base_url);
  const headers = new Headers();
  if (upstream.api_key) {
    headers.set('authorization', `Bearer ${upstream.api_key}`);
  }

  try {
    const resp = await fetchFn(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(TIMEOUT),
    });

    if (resp.ok) {
      const newCount = upstream.consecutive_success + 1;
      if (newCount >= RECOVERY_THRESHOLD) {
        if (!upstream.healthy) {
          // 恢复：healthy=0 → 1，清除模型缓存
          invalidateGroupCache(upstream.group);
        }
        markUpstreamHealth(upstream.id, true);
      } else {
        updateSuccessCountAtomic(upstream.id);
      }
    } else {
      if (upstream.healthy) {
        // 异常：healthy=1 → 0，清除模型缓存
        invalidateGroupCache(upstream.group);
      }
      markUpstreamHealth(upstream.id, false, `HTTP ${resp.status}`);
    }
  } catch (err) {
    if (upstream.healthy) {
      // 网络错误：healthy=1 → 0，清除模型缓存
      invalidateGroupCache(upstream.group);
    }
    const msg = err instanceof Error ? err.message : String(err);
    markUpstreamHealth(upstream.id, false, msg);
  }
}
```

> **循环依赖检查：** `health.ts → models.ts → db.ts`，`db.ts` 不依赖 `health.ts` 或 `models.ts`，无循环依赖。
>
> **变更说明：** 与当前 `health.ts` 代码相比，仅在健康状态**实际发生变化时**（`!upstream.healthy` 或 `upstream.healthy` 条件成立时）才调用 `invalidateGroupCache`。这避免了不必要的缓存清除操作。

### 3.4 测试设计

#### 3.4.1 单元测试：balancer.test.ts

```typescript
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';

// 测试策略：使用 :memory: SQLite，预先播种测试数据
// 验证内容：
// - 空列表返回 null
// - 按 priority 排序（高优先级优先）
// - 加权概率分布（多次调用统计）
// - group 过滤正确
```

| 测试用例 | 描述 |
|---------|------|
| `返回 null 当组无 upstream` | 查询不存在的 group |
| `返回 null 当所有 upstream unhealthy` | 所有记录 healthy=0 |
| `返回 null 当所有 upstream disabled` | 所有记录 is_active=0 |
| `返回 null 当所有 upstream deleted` | 设置 deleted_at |
| `选择最高 priority 的 upstream` | priority 10 > 5 > 0 |
| `加权分布符合概率` | weight 5 和 weight 1，统计 1000 次 |
| `group 过滤正确` | 不同 group 互不干扰 |

#### 3.4.2 单元测试：db.test.ts

```typescript
// 测试策略：每次测试前 initDb() + :memory: 数据库
// 使用 getDb() 直接验证数据
```

| 测试用例 | 描述 |
|---------|------|
| `initDb 创建表` | upstreams 表和 groups 表存在 |
| `createUpstream 插入并返回` | 创建后能查询到 |
| `createUpstream 校验 base_url 去尾斜杠` | `http://a.com/` → `http://a.com` |
| `listUpstreams 不支持软删除` | 软删除后不在列表 |
| `getUpstream 返回 null 当已删除` | 软删除后查询为 null |
| `deleteUpstream 软删除` | deleted_at 不为空 |
| `updateUpstream 部分更新` | 只更新 weight，其他字段不变 |
| `updateUpstream group 变更自动创建` | 更新 group 到不存在的组时自动创建 |
| `listHealthyUpstreams 条件正确` | healthy=1 AND is_active=1 AND deleted IS NULL |
| `markUpstreamHealth 设置健康状态` | healthy 和 last_error 同步更新 |
| `updateSuccessCountAtomic 原子递增` | 并发安全 |
| `resetAllConsecutiveSuccess 全部归零` | 不影响其他字段 |
| `getGroup / createGroup / deleteGroup` | 组的基本 CRUD |
| `countGroupUpstreams 统计正确` | total 和 healthy 计数 |
| `migrateGroups 自动创建默认组` | 初始化后 default 组存在 |

#### 3.4.3 单元测试：health.test.ts

```typescript
// 测试策略：使用 checkUpstream(upstream, mockFetchFn) 的 fetchFn DI
```

| 测试用例 | 描述 |
|---------|------|
| `成功响应标记 healthy` | mock fetch 返回 200，3 次连续后 healthy=1 |
| `HTTP 非 200 标记 unhealthy` | mock fetch 返回 500，立即标记 unhealthy |
| `超时标记 unhealthy` | mock fetch 不 resolve，超时 5s 后标记 |
| `网络错误标记 unhealthy` | mock fetch reject |
| `恢复门限 3 次` | 连续 3 次成功才恢复 |
| `恢复门限失败重置` | 2 次成功 + 1 次失败 → 计数重置为 0 |
| `manualCheck 返回正确` | 存在/不存在/健康/不健康 |
| `healthy=false 时不触发恢复` | 已在 unhealthy 状态 |

#### 3.4.4 单元测试：proxy.test.ts

**测试策略（双模式）：**

```
模式 A — Header 过滤（用本地 mock HTTP 服务）
  启动 Bun.serve({ port: 0 }) 作为 mock upstream
  → 发送请求，mock 记录收到的 headers
  → 断言：仅白名单 header 被透传
  → 断言：响应头黑名单被过滤

模式 B — 超时/取消（用不可达地址）
  设置 base_url 为 http://localhost:0（端口 0 无服务监听）
  → 断言：超时后返回 502
  → 断言：catch 块触发被动健康检查
```

**基础设施示例：**
```typescript
// Mode A: header filtering test
const mockServer = Bun.serve({
  port: 0,
  fetch(req) {
    // 记录收到的请求头，供断言使用
    const receivedHeaders = Object.fromEntries(req.headers.entries());
    // 将收到的 headers 编码到响应体中返回
    return new Response(JSON.stringify(receivedHeaders), {
      headers: {
        'content-type': 'application/json',
        'x-custom': 'test',
        'set-cookie': 'should=bestripped',  // 验证黑名单
        'server': 'nginx',                   // 验证黑名单
      },
    });
  },
});
const port = mockServer.port;
// ... 通过 proxy.forwardRequest() 发送请求到 localhost:port
// ... 断言返回的响应头不含 set-cookie 和 server
mockServer.stop();
```

```typescript
// Mode B: timeout test
// 直接使用 base_url = 'http://localhost:0' 或已关闭的端口
// forwardRequest 应返回 502
```

| 测试用例 | 模式 | 描述 |
|---------|------|------|
| `请求头白名单过滤` | A | 只透传 content-type/accept/authorization/x-* |
| `响应头黑名单过滤` | A | 移除 transfer-encoding/connection/set-cookie/server |
| `upstream api_key 覆盖 Authorization` | A | 设了 api_key 时替换 |
| `upstream 无 api_key 时移除 Authorization` | A | 不携带出站 Authorization |
| `超时返回 502` | B | 连接不响应的地址，60s 超时 |
| `取消传播触发的 catch` | B | `req.signal` 触发 abort 后 catch 块执行 |

#### 3.4.5 单元测试：models.test.ts

```typescript
// 测试策略：mock fetch 返回预设模型列表
```

| 测试用例 | 描述 |
|---------|------|
| `无健康 upstream 返回空列表` | listHealthyUpstreams 返回空 |
| `单个 upstream 返回模型` | 模型列表正确透传 |
| `多 upstream 模型合并去重` | 同名模型合并为一个 |
| `模型名冲突标记 @upstream` | 同名模型第二个追加 source |
| `单个 upstream 超时不阻塞` | Promise.allSettled 捕获 |
| `所有 upstream 都挂时返回空列表` | 全部 rejected |
| `缓存 30 秒` | 第二次请求不触发上游调用 |
| `缓存过期后重新请求` | 30s 后缓存失效 |

#### 3.4.6 集成测试：tests/proxy.test.ts

```typescript
// 测试策略：启动真实 Bun.serve() + mock upstream HTTP 服务
// 使用临时文件做 DB（测试结束后删除）
```

| 测试用例 | 描述 |
|---------|------|
| `e2e: 健康探针` | GET /health → 200 |
| `e2e: 管理 API 认证` | 无 token → 401 |
| `e2e: 注册并代理上游` | POST /admin/upstreams → 转发到 mock → 收到响应 |
| `e2e: 流式代理` | stream=true → SSE 分块 |
| `e2e: 503 无健康 upstream` | 所有 upstream unhealthy → 503 |
| `e2e: 分组路由` | /llama/v1/* → llama 组 |
| `e2e: 模型聚合` | GET /v1/models → 聚合列表 |
| `e2e: 软删除后不再路由` | 删除后下一个请求 → 503 |
| `e2e: 健康检查自动更新` | 注册不可用 URL → 15s 内 healthy=0 |
| `e2e: 单二进制构建后启动` | bun build --compile → ./llm-proxy → e2e |

**集成测试基础设施：**

```typescript
// setup.ts — 每次测试套件前调用
// ⚠️ 关键注意：集成测试用临时文件，单元测试用 :memory:
import { Database } from 'bun:sqlite';
import { initDb, getDb } from '../src/db';
import crypto from 'crypto';

// 使用随机化路径避免并行测试文件间的竞态
// 每个测试文件生成唯一路径：bun test 并行执行时互不干扰
const TEST_DB = `/tmp/upstream-test-${crypto.randomUUID()}.db`;

export function setupTestEnv() {
  cleanup();
  process.env.DB_PATH = TEST_DB;
  process.env.ADMIN_TOKEN = 'test-token';
  initDb();
}

export function teardownTestEnv() {
  cleanup();
}

function cleanup() {
  try { Bun.spawnSync(['rm', '-f', TEST_DB]); } catch {}
}
```

### 3.5 环境变量清单

当前代码中使用的所有环境变量（新增 `STARTUP_CHECK_TIMEOUT`）：

| 变量 | 默认值 | 位置 | 说明 |
|------|--------|------|------|
| `PORT` | `8000` | `index.ts:16` | HTTP 监听端口 |
| `DB_PATH` | `./upstream.db` | `src/db.ts:5` | SQLite 数据库文件路径 |
| `ADMIN_TOKEN` | — | `src/auth.ts:4` | 管理 API Bearer token（必填，与 ADMIN_PASSWORD 二选一或同时设置） |
| `ADMIN_PASSWORD` | — | `src/auth.ts:7` | UI 登录密码（必填，公网部署必须设置） |
| `HEALTH_CHECK_INTERVAL` | `15000` | `src/health.ts:10` | 健康检查周期（毫秒） |
| `HEALTH_CHECK_TIMEOUT` | `5000` | `src/health.ts` (新增) | 每次健康检查请求的超时（毫秒） |
| `RECOVERY_THRESHOLD` | `3` | `src/health.ts` (新增) | 恢复健康所需的连续成功次数 |
| `STARTUP_CHECK_TIMEOUT` | `0` | `index.ts` (新增) | 启动时等待健康检查的超时（毫秒），0 表示不等待 |

### 3.6 DEPLOY.md 结构

```
# DEPLOY.md

## 环境变量参考
[完整表格，含变量名、默认值、必填、说明]

## 快速部署（AutoDL）
### 前置条件
- Bun 运行时（或使用编译后的二进制）
- SQLite（Bun 内置，无需额外安装）

### 步骤
1. 克隆/上传项目
2. 安装依赖：bun install
3. 设置环境变量：ADMIN_PASSWORD / ADMIN_TOKEN
4. 启动：bun run index.ts

## 二进制部署（无 Bun 环境）
1. bun build --compile --outfile llm-proxy index.ts
2. 将 llm-proxy 传输到目标机器
3. 运行：./llm-proxy

## Docker 部署（可选）
[Dockerfile 示例]

## 生产环境检查清单
- [ ] ADMIN_PASSWORD 已设置（强密码）
- [ ] ADMIN_TOKEN 与 ADMIN_PASSWORD 不同（避免泄露关联）
- [ ] HTTPS 已配置（Caddy / Nginx / Cloudflare Tunnel）
- [ ] DB_PATH 指向持久化路径
- [ ] 启动自检已配置（STARTUP_CHECK_TIMEOUT）
- [ ] 日志持久化（stdout → 日志收集）

## 安全建议
- 公网部署必须配置 HTTPS
- 管理 API 路径建议通过反向代理限制 IP 白名单
- 定期备份 upstream.db
```

---

## 四、实施步骤

### 实施顺序

```
  步骤 1: models.ts         (新模块，独立可测)
       ↓
  步骤 2: index.ts 改造      (+/v1/models GET 路由 + 启动自检)
       ↓
  步骤 3: 单元测试            (5 个 test 文件，可并行编写)
       ↓
  步骤 4: 集成测试            (端到端验证)
       ↓
  步骤 5: 验证二进制构建       (bun build --compile)
       ↓
  步骤 6: DEPLOY.md          (集中环境变量参考)
       ↓
  步骤 7: README.md          (完整重写)
```

### 分步详情

#### 步骤 1：新建 `src/models.ts`（~80 行）

**内容：**
- `getAggregatedModels(group)` → Response
- 缓存实现（Map + TTL）
- 并发请求上游 `/v1/models`
- 合并去重 + 来源标记

**验证方法：**
```typescript
// 手动验证：配合 mock upstream
bun run scripts/mock-upstream.ts &
ADMIN_TOKEN=dev bun run index.ts
curl -X POST -H "Authorization: Bearer dev" \
  -H "Content-Type: application/json" \
  -d '{"name":"mock","base_url":"http://localhost:11434","group":"default"}' \
  http://localhost:8000/admin/upstreams
# 等待 15s 健康检查完成
curl http://localhost:8000/v1/models -H "Authorization: Bearer dev"
# 预期：聚合模型列表
```

#### 步骤 2：改造 `index.ts`（~+20 行）

**改动点：**
1. 增加 `import { getAggregatedModels } from './src/models'`
2. `handleGroupRoute` 中增加 GET 分支（`url.pathname.endsWith('/v1/models')`）
3. 当前 GET 返回 405 → 改为走模型聚合路径
4. 当前 POST 分支保持不变

**验证方法：**
```bash
# GET /v1/models 应返回聚合结果而非 405
curl http://localhost:8000/v1/models -H "Authorization: Bearer dev"
# 预期：200 {"object":"list","data":[...]} 或空列表
```

#### 步骤 3-4：编写测试（~400 行）

按以下优先级编写（可并行）：

| 优先级 | 文件 | 估计行数 | 层 |
|--------|------|---------|-----|
| P0 | `src/balancer.test.ts` | ~40 | 单元测试 |
| P0 | `src/db.test.ts` | ~100 | 单元测试 |
| P0 | `src/health.test.ts` | ~60 | 单元测试 |
| P0 | `src/models.test.ts` | ~60 | 单元测试 |
| P1 | `src/proxy.test.ts` | ~40 | 单元测试 |
| P1 | `tests/proxy.test.ts` | ~100 | 集成测试 |

**验证方法：**
```bash
bun test
# 预期：所有测试通过
```

#### 步骤 5：验证二进制构建

**内容：**
```bash
# 1. 方案 A（首选）：--assets 标志
bun build --compile --assets src/admin-ui --outfile llm-proxy index.ts

# 2. 检查产物
ls -lh llm-proxy
# 预期：~45-60MB

# 3. 启动并验证管理 UI
ADMIN_TOKEN=prod ./llm-proxy &
sleep 2
curl http://localhost:8000/health      # 健康探针
curl http://localhost:8000/admin/ -H "Authorization: Bearer prod"  # 管理 UI
kill %1

# 4. 如果方案 A 失败 → 回退到方案 B
#    复制 admin-ui 目录到二进制同级目录再测试
cp -r src/admin-ui ./admin-ui
bun build --compile --outfile llm-proxy index.ts
ADMIN_TOKEN=prod ./llm-proxy &
```

**兜底方案：** 详见 D-P4-05 的三阶降级表。实现时先验方案 A（`--assets`），不行就方案 B（外部目录），最后方案 C（全部内联）。

#### 步骤 6：创建 `DEPLOY.md`

**内容：** 按 3.6 节结构编写，涵盖：
- 环境变量参考表
- AutoDL 公网部署步骤
- 二进制构建与部署
- Docker 示例
- 生产检查清单
- 安全建议

#### 步骤 7：重写 `README.md`

**内容：**
```markdown
# Upstream Cluster

[一句话描述：聚合多个 OpenAI 兼容 LLM 上游为单一 URL]

## 功能特性
- 代理转发（流式 SSE / 非流式）
- 健康检查（主动 + 被动）
- 分组路由（/:group/v1/*）
- 管理 API + 管理 UI
- 模型聚合（GET /v1/models）
- 单二进制部署

## 快速开始（5 步）
1. bun install
2. ADMIN_TOKEN=my-token bun run index.ts
3. curl -X POST ... /admin/upstreams (注册 upstream)
4. curl ... /v1/chat/completions (测试代理)
5. 浏览器打开 http://localhost:8000/admin (管理面板)

## 文档
- DEPLOY.md — 部署指南
- docs/1-详细需求记录.md — 完整需求规格
- docs/2-路线图.md — 阶段规划
```

---

## 五、验证方案

### 5.1 回归验证

```bash
# 1. 启动服务
ADMIN_TOKEN=dev bun run index.ts

# 2. 注册 mock upstream
curl -X POST http://localhost:8000/admin/upstreams \
  -H "Authorization: Bearer dev" \
  -H "Content-Type: application/json" \
  -d '{"name":"mock","base_url":"http://localhost:11434"}'

# 3. + 启动 mock upstream（另一个终端）
bun run scripts/mock-upstream.ts

# 4. 验证代理（非流式）
curl -X POST http://localhost:8000/v1/chat/completions \
  -H "Authorization: Bearer dev" \
  -H "Content-Type: application/json" \
  -d '{"model":"test","messages":[{"role":"user","content":"hi"}]}'
# 预期：{"choices":[{"message":{"content":"Hello from mock!"}}]}

# 5. 验证流式
curl -X POST http://localhost:8000/v1/chat/completions \
  -H "Authorization: Bearer dev" \
  -H "Content-Type: application/json" \
  -d '{"model":"test","messages":[{"role":"user","content":"hi"}],"stream":true}'
# 预期：SSE 分块

# 6. 验证管理 API
curl http://localhost:8000/admin/upstreams \
  -H "Authorization: Bearer dev"
# 预期：upstream 列表

# 7. 验证管理 UI
# 浏览器打开 http://localhost:8000/admin
```

### 5.2 模型聚合验证

```bash
# 注册 2 个 mock upstream（不同端口）
curl -X POST ... -d '{"name":"mock-1","base_url":"http://localhost:11434"}' ...
curl -X POST ... -d '{"name":"mock-2","base_url":"http://localhost:11435"}' ...

# 验证模型聚合
curl http://localhost:8000/v1/models -H "Authorization: Bearer dev"
# 预期：{"object":"list","data":[...]}

# 验证分组聚合
curl http://localhost:8000/llama/v1/models -H "Authorization: Bearer dev"
# 预期：llama 组的模型列表（或空）

# 验证缓存
curl http://localhost:8000/v1/models -H "Authorization: Bearer dev"
# 第二次调用不触发上游查询（可在服务端日志确认）
```

### 5.3 测试验证

```bash
# 全部测试通过
bun test
# 预期：所有 it 块通过

# 单独运行某测试
bun test src/balancer.test.ts

# 查看覆盖率（如果 bun 支持）
# bun test --coverage
```

### 5.4 二进制构建验证

```bash
# 构建产物（先尝试方案 A：--assets 嵌入 admin-ui）
bun build --compile --assets src/admin-ui --outfile llm-proxy index.ts

# 验证产物可执行
file llm-proxy
# 预期：Mach-O 64-bit executable (macOS) 或 ELF (Linux)

# 验证启动（不依赖 bun）
ADMIN_TOKEN=prod ./llm-proxy &
sleep 2
curl http://localhost:8000/health                     # 预期：{"status":"ok"}
curl http://localhost:8000/admin/ -H "Authorization: Bearer prod" | head -5
# 预期：返回管理面板 HTML（而非 404/纯文本）
kill %1

# 如果方案 A 管理 UI 不可用，尝试方案 B：
cp -r src/admin-ui ./
bun build --compile --outfile llm-proxy index.ts
./llm-proxy &
curl http://localhost:8000/admin/ -H "Authorization: Bearer prod"
```

### 5.5 优雅关闭回归

```bash
ADMIN_TOKEN=dev bun run index.ts &
PID=$!
sleep 2
kill -TERM $PID
# 预期：日志输出 "Shutting down gracefully..."，进程干净退出
```

### 5.6 边界场景

| 场景 | 预期行为 | 验证方法 |
|------|---------|---------|
| `GET /v1/models` 无健康 upstream | `{"object":"list","data":[]}` | 注册 unhealthy upstream 后请求 |
| `GET /nonexistent/v1/models` (不存在的组) | 404 | 请求不存在的组 |
| 单个 upstream 的 `/v1/models` 超时 | 其他 upstream 模型正常返回 | 注册一个不返回的 upstream |
| 所有 upstream 的 `/v1/models` 超时 | 空列表 | 全部连不上 |
| 模型名冲突 | 第二个加 `@upstream_name` | 两个 mock 返回相同模型名 |
| 启动自检超时 | 继续启动，不阻塞 | 设 `STARTUP_CHECK_TIMEOUT=1000` |
| `bun test` 失败时不退出 | 输出失败详情 | 故意引入错误 |
| 二进制产物跨平台 | 目标 OS 原生格式 | `uname` 检查 |

---

## 六、风险与注意事项

| 风险 | 影响 | 缓解 |
|------|------|------|
| `Bun.file()` 动态读取的文件不被 `bun build --compile` 自动内嵌 | 管理 UI 404 | 三阶降级：A. `--assets src/admin-ui` → B. 同目录外部资源 → C. 全部内联硬编码（详见 D-P4-05） |
| 模型聚合请求携带 api_key 可能触发上游 key 认证消耗 | 上游感知代理的健康检查 | 使用上游 `/v1/models`（通常不消耗配额）；如消耗则配置 `health_check_path` 为 `/health` |
| 大量 upstream 并发请求 `/v1/models` 导致上游负载波动 | 集中请求风暴 | 缓存 30s 显著降低频率；`Promise.allSettled` 并发数由 OS 连接池限制自然节流 |
| 测试破坏开发数据库 | 开发数据丢失 | 测试使用 `:memory:` 或独特临时文件路径（含 `randomUUID()`），不应污染默认 `upstream.db` |
| `bun test` 时全局副作用（initDb, Bun.serve）干扰 | 测试互相影响 | 单元测试使用 `:memory:` 隔离（注意模块缓存约束）；集成测试使用 `beforeAll`/`afterAll` 管理生命周期 |
| `:memory:` 数据库因模块缓存导致并行测试共享同一实例 | 测试数据互相污染 | 每个测试文件在顶层尽早设 `process.env.DB_PATH`；或改用临时文件路径 |
| ADMIN_TOKEN 硬编码在测试中 | 测试泄露 | 测试在 `beforeAll` 中设置环境变量，`afterAll` 恢复 |
| 模型缓存在上游健康状态变化时不自动失效 | 不健康上游的模型最多滞留 30s | 已解决：`models.ts` 导出 `invalidateGroupCache(group)`，§3.3.4 已完整展示 `health.ts` 中在 0→1 和 1→0 时调用的集成代码 |
| 二进制构建 ~50MB 较大 | 分发耗时 | 单二进制包含 Bun 运行时，大小正常。可用 upx 压缩（~15MB）|
| 模型列表数据量超出预期（50 upstream × 20 模型） | 响应体增大 | 1000 条模型的 JSON < 50KB，无性能问题 |

---

## 七、与前期 Phase 的衔接

### 7.1 Phase 1~3 已完成的衔接点

| 预留标记 | Phase 4 处理 |
|---------|-------------|
| index.ts POST-only `/v1/*` | 新增 GET `/v1/models` 支持 |
| proxy.ts GET body 条件处理 | 保持不变（GET 无 body） |
| mock-upstream.ts `/v1/models` 返回空列表 | 改造为返回模拟模型数据（OpenAI 标准格式，至少 2 个模型名） |
| `scripts/mock-upstream.ts` | 增加模拟模型数据（至少 2 个不同模型名，用于去重和冲突标记测试） |

### 7.2 对 Phase 5 的衔接标记

| 位置 | 标记 | 说明 |
|------|------|------|
| `src/models.ts` | `// Phase 5: 可在此处插入模型变化事件` | 模型列表变化时推送到 Webhook |
| `src/proxy.ts` | `// Phase 5: 在此处插入请求日志` | 在 proxy 中记录请求到 proxy_logs 表 |
| `src/models.ts` | `// Phase 5: 模型名按 endpoint 筛选` | 支持 `?model=xxx` 查询参数过滤 |
| `DEPLOY.md` | `// Phase 5: 补充 Prometheus 暴露端口和采集配置` | metrics 端点部署说明 |

---

## 八、参考来源

- `docs/1-详细需求记录.md` — 需求规格（M-01~04 模型聚合、3.1 配置项）
- `docs/2-路线图.md` — Phase 4 范围、交付物清单、待讨论问题
- `docs/4-Phase-1-核心代理骨架实施方案.md` — Phase 1 实现细节、设计决策
- `docs/5-Phase-2-健康检查与管理API实施方案.md` — Phase 2 实现细节
- `docs/6-Phase-3-管理UI设计与实施方案.md` — Phase 3 实现细节
- `index.ts` — 当前主入口代码（163 行）
- `src/models.ts` (待新建) — 模型聚合模块
- `src/balancer.ts` — 现有负载均衡逻辑
- `src/proxy.ts` — 现有转发逻辑
- `scripts/mock-upstream.ts` — 现有 mock 上游
- Bun 文档: https://bun.sh/docs/test/write — 测试框架
- Bun 文档: https://bun.sh/docs/bundler/executables — 二进制编译
