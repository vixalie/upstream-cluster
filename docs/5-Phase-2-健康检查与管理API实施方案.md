# Phase 2：健康检查 + 管理 API 实施方案

> 基于路线图、Phase 1 实现方案、Group API Key 设计文档，结合 Think 推演讨论后形成的 Phase 2 实施细案。

---

## 修订记录

| 日期 | 版本 | 内容 |
|------|------|------|
| 2026-06-23 | v1 | 初始版本，基于 Think 推演 + 讨论确认产出 |

---

## 一、背景与目标

### 1.1 范围

Phase 2 是 **LLM Upstream Proxy** 的第二里程碑，在 Phase 1 核心代理骨架的基础上，新增健康检查自动化和完整管理 API。

**核心能力变化：**
- upstream 可以动态注册和删除（不再依赖 seed 脚本或 `bun -e`）
- upstream 健康状况自动检测（定时循环 + 被动触发）
- 新增分组路由 `/:group/v1/*` 和 Group API Key 认证
- 管理 API 通过 Bearer Token 鉴权保护

### 1.2 交付物

| 类型 | 文件 | 职责 | 状态 |
|------|------|------|------|
| 新增 | `src/health.ts` | 定时健康检查循环、并发检查、恢复门限、手动检查 | 新建 |
| 新增 | `src/admin.ts` | 管理 API CRUD（Upstream + Group + 健康总览） | 新建 |
| 新增 | `src/auth.ts` | 认证中间件（Admin Bearer + Group API Key + Master Key） | 新建 |
| 改造 | `src/types.ts` | 追加 Group 类型 | 改造 |
| 改造 | `src/db.ts` | 新增 groups 表、CRUD 方法、健康状态更新、自动迁移 | 改造 |
| 改造 | `src/proxy.ts` | 被动检查触发、出站 Authorization 修复 | 改造 |
| 改造 | `index.ts` | 追加 `/admin/*` 路由、`/:group/v1/*` 分组路由、健康检查启动 | 改造 |

### 1.3 成功标准

- [ ] `bun run index.ts` 启动成功，无 ADMIN_TOKEN 时拒绝启动
- [ ] `curl POST /v1/chat/completions` 仍能代理（回归 Phase 1 功能）
- [ ] `curl POST /v1/chat/completions` 不带认证 → 401（Phase 2 新增行为）
- [ ] `curl POST /llama/v1/chat/completions` 能按组路由
- [ ] Group CRUD 全流程：创建/查看/列表/更新/删除 group
- [ ] 管理 API CRUD 全部正常工作（创建/读取/更新/删除 upstream）
- [ ] 管理 API 统一返回格式：所有响应均为 JSON `{ error?: {...}, ... }`
- [ ] 健康检查循环每 15s 运行，不健康 upstream 自动标记 healthy=0
- [ ] 恢复门限工作：连续 3 次成功才标记 healthy=1
- [ ] Group API Key 认证生效：错误 key → 401，正确 key → 放行
- [ ] ADMIN_TOKEN 作为 Master Key 可通过任何 group 认证
- [ ] 空 key group（如未设 key 的 default）→ 非 ADMIN_TOKEN 请求 → 401
- [ ] 创建 upstream 时若 group 不存在，自动创建
- [ ] 空 group（无 upstream）可删除
- [ ] 有 upstream 引用的 group 不可删除 → 409
- [ ] `base_url` 末尾带 `/` 时自动去尾
- [ ] 被动检查：上游连接失败时立即标记 healthy=0
- [ ] `/admin/health` 返回组维度的健康聚合数据

### 1.4 不包含的内容

- 管理 UI 登录页面和 session 管理（Phase 3）
- 暴力破解防护和 IP 锁定（Phase 3 随 UI 登录一起实现）
- 模型聚合 `/v1/models`（Phase 4）
- 请求日志和 Prometheus 指标（Phase 5）
- Group API Key 的 hash 存储（保持明文，与 upstream.api_key 一致）
- 管理 API 审计日志（Phase 5 候选）
- 健康状态变化通知/Webhook（Phase 5 候选）
- CORS 支持（Phase 3 管理 UI 时引入）

### 1.5 ⚠️ Phase 1 → Phase 2 升级注意事项

从 Phase 1 升级到 Phase 2 涉及以下破坏性变更，请逐项确认：

**1.5.1 `/v1/*` 路由从无认证变为需要认证**

Phase 1 中 `/v1/*` 是无条件转发的；Phase 2 中 `/v1/*` 被路由到 `default` group，需通过 Layer 2 认证。

| 场景 | Phase 1 | Phase 2 |
|------|---------|---------|
| `POST /v1/chat/completions` 无 `Authorization` | ✅ 转发到 upstream | ❌ 401 |
| `POST /v1/chat/completions` 带 `ADMIN_TOKEN` | ✅ 透传 | ✅ 放行（Master Key） |
| `POST /v1/chat/completions` 带 `default` group key | N/A | ✅ 放行 |

**迁移步骤：**
```
1. 为 default group 设置一个 api_key（或直接使用 ADMIN_TOKEN）
2. 更新所有客户端，确保请求携带正确的 Authorization header
3. 如想保持无认证，可在前置 nginx 添加 Authorization header 注入
```

**1.5.2 ADMIN_TOKEN 强制要求**

Phase 1 无 token 要求；Phase 2 必须在环境变量中设置 `ADMIN_TOKEN` 或 `ADMIN_PASSWORD`。

```bash
# 开发环境
export ADMIN_TOKEN=dev-token-123

# 生产环境（建议与 ADMIN_PASSWORD 共用或独立设置）
export ADMIN_TOKEN=$(openssl rand -hex 32)
export ADMIN_PASSWORD=my-secure-password  # Phase 3 UI 登录使用
```

**1.5.3 健康检查自动覆盖手动状态**

Phase 2 启动后，健康检查循环会接管所有 upstream 的健康状态管理。Phase 1 中通过直接操作 DB 设置的 `healthy` 值会在第一轮检查后被覆盖。

**1.5.4 启动自检流程**

```bash
# 升级后首次启动，建议按以下步骤验证：
# 1. 设置 ADMIN_TOKEN
export ADMIN_TOKEN=upgrade-test

# 2. 备份旧 DB 文件
cp upstream.db upstream.db.bak

# 3. 启动新版本，检查自动迁移日志
bun run index.ts

# 4. 验证原有数据完整
curl /admin/upstreams -H "Authorization: Bearer upgrade-test"

# 5. 验证 `/v1/*` 认证
# 预期通过（ADMIN_TOKEN 是 Master Key）
curl /v1/chat/completions -H "Authorization: Bearer upgrade-test" ...
# 预期拒绝（无认证）
curl /v1/chat/completions ...
```

---

## 二、架构总览

### 2.1 路由拓扑

```
请求
 ├─ GET /health                         → 健康探针（不变）
 ├─ /admin/*                            → admin.ts（新增：CRUD + Admin Bearer 认证）
 ├─ /:group_name/v1/*                   → proxy.ts + auth.ts + balancer（新增：分组路由 + Layer 2 认证）
 ├─ /v1/*                               → proxy.ts + auth.ts + balancer（新增：默认组降级 + Layer 2 认证）
 └─ 其他                                → 404（不变）
```

### 2.2 模块依赖图

```
types.ts                    ← 所有模块依赖
    │
    ▼
  db.ts                      ← health.ts, admin.ts, auth.ts, balancer.ts, proxy.ts
    │
    ├──▶ health.ts           ← index.ts（启动）
    │
    ├──▶ auth.ts             ← admin.ts, index.ts（Layer 1 + Layer 2 认证）
    │
    └──▶ admin.ts            ← index.ts（管理 API 路由）
           │
           ▼
      balancer.ts (不变)     ← proxy.ts
           │
           ▼
      proxy.ts (改造)        ← index.ts（代理转发）
           │
           ▼
      index.ts               ← 入口（路由分发 + 启动串联）
```

### 2.3 认证体系（两层的实现范围）

```
Layer 1: 管理 API 认证 ← Phase 2 实现
  ADMIN_TOKEN — Bearer 校验，保护 /admin/*

Layer 2: 代理入站认证 ← Phase 2 实现
  Group API Key — 按组校验
  ADMIN_TOKEN — Master Key，可通过任何 group
  保护 /:group/v1/* 和 /v1/*

Layer 3: 代理出站鉴权 ← Phase 1 已有 + 修复
  Upstream API Key — 保持不变
  修复：upstream 无 api_key 时移除 Authorization
```

---

## 三、设计决策

以下为 Phase 2 的关键设计决策，每个标注置信度。

### D-P2-01：Upstream ID 生成策略

**决策：** 使用 `crypto.randomUUID()` 生成 UUID v4。

```typescript
const id = crypto.randomUUID();
```

**理由：**
- Bun 内置 API，零依赖
- 碰撞概率可忽略，无需检查唯一性
- 简单直接，一行代码

**置信度：** [高：Bun 内置 API + 通用实践]

### D-P2-02：健康检查频率配置

**决策：** 通过环境变量 `HEALTH_CHECK_INTERVAL` 配置，默认 15000ms。超时时间 5s 硬编码。

```typescript
const INTERVAL = parseInt(process.env.HEALTH_CHECK_INTERVAL || '15000');
const TIMEOUT = 5_000; // 硬编码，不需要环境变量
```

**理由：**
- 一行环境变量读取，零成本灵活性
- 超时时间固定简化实现，且 5s 对于内网 upstream 绰绰有余
- 不引入 DB 配置表——增加复杂度且无必要

**置信度：** [高：通用配置实践]

### D-P2-03：启动时健康检查时机

**决策：** 先 listen 接受请求，后台立即跑第一轮健康检查。

**理由：**
- 启动延迟为零——不等待第一轮检查完成即可对外服务
- Phase 1 中 `healthy` 默认已是 0，第一轮检查完成前返回 503 是合理的降级行为
- 如果先检查再 listen，最差情况 50 个 upstream × 5s 超时 = 250s 才能开始服务

**置信度：** [高：降级行为符合 Phase 1 设计]

### D-P2-04：恢复门限逻辑

**决策：** 连续 3 次成功才标记 `healthy=1`。用 TypeScript 代码而非 SQL 实现条件判断。

```typescript
// 执行时机：健康检查请求返回 2xx
const newCount = current.consecutive_success + 1;
if (newCount >= RECOVERY_THRESHOLD) {
  // SET healthy=1, consecutive_success=0
  markUpstreamHealthy(id);
} else {
  // SET consecutive_success=newCount
  incrementSuccessCount(id, newCount);
}
```

**理由：**
- SQL 中做条件判断可读性差，代码层判断清晰
- 避免网络抖动导致频繁切换（连续 3 次 ≈ 最差 45s 恢复）
- 恢复阈值 3 符合需求文档 D-08

**置信度：** [高：需求文档 D-08 已确认]

### D-P2-05：ADMIN_TOKEN 未设时行为

**决策：** 启动时校验 `ADMIN_TOKEN` 或 `ADMIN_PASSWORD`，两者均未设则拒绝启动。

```typescript
const adminToken = process.env.ADMIN_TOKEN || process.env.ADMIN_PASSWORD;
if (!adminToken) {
  console.error('✗ ADMIN_TOKEN or ADMIN_PASSWORD must be set. Refusing to start.');
  process.exit(1);
}
```

**理由：**
- Phase 2 的管理 API 需要 Bearer 认证保护，无 token 等于裸奔
- 即使内网环境，也应有意设置 token，而非默认无认证
- `ADMIN_PASSWORD` 作为备选源——Phase 3 需要它做 UI 登录，设一个同时覆盖两层
- 开发环境可以随意设一个值（如 `ADMIN_TOKEN=dev`），无额外负担

**否决备选方案：** "无 token 时允许所有请求 + 启动警告"——给裸奔留了口子，安全敏感操作不应依赖人工留意警告。

**置信度：** [高：安全最佳实践]

### D-P2-06：是否拆分 server.ts

**决策：** 暂不拆分 server.ts。所有路由在 `index.ts` 的 `handleRequest` 中分发，管理 API 路由 dispatch 封装在 `admin.ts`。

**理由：**
- Phase 2 总路由约 15 条（3 条 Phase 1 × 3 条 /admin 分组 × 12 条管理 API），仍可用 if-else/正则匹配清晰组织
- `admin.ts` 承担了管理 API 的内部 dispatch，不混在 index.ts 中
- Phase 3 如果引入管理 UI 路由，届时再评估拆分

**置信度：** [高：Phase 1 决策 D-P1-03 延续 + 实际路由量评估]

### D-P2-07：被动检查触发范围

**决策：** 仅网络连接错误（连接失败、DNS 解析失败、连接超时）触发被动标记 `healthy=0`。HTTP 4xx/5xx 不触发。

**理由：**
- HTTP 4xx/5xx 意味着 upstream 服务在运行，只是业务层面异常
- 429（rate limit）或 500（服务内部错误）标记为 unhealthy 会导致频繁抖动
- 主动健康检查的轮次会自动发现持续性 HTTP 问题（5s 超时后连接失败才会判为不健康）

**置信度：** [中：需结合实际运营验证。如果线上发现 HTTP 503 应判不健康但主动检查未覆盖的场景，再调整]

### D-P2-08：Group API Key 出站移除策略

**决策：** 转发时若 upstream 无 `api_key`，**移除** `Authorization` 请求头（不透传 group key 或 client key 到上游）。

```typescript
if (upstream.api_key) {
  headers.set('authorization', `Bearer ${upstream.api_key}`);
} else {
  headers.delete('authorization');
}
```

**理由：**
- group key 只应认证"谁可以访问这个组"，不应泄露给上游
- 与 Group API Key 设计文档 §4.2 Step 5 一致
- Phase 1 已预留衔接标记（proxy.ts 注释）

**置信度：** [高：Group API Key 设计文档已确认]

### D-P2-09：管理 API 不拆分独立文件

**决策：** 所有管理 API 路由统一放在 `src/admin.ts`，不按资源类型（upstream / group / health）拆成多个文件。

**理由：**
- 总代码量约 180 行，一个文件完全容纳
- 路由 dispatch 集中便于维护
- 拆分多个文件增加导航成本，收益甚微

**置信度：** [高：与 Phase 1 简洁原则一致]

---

## 四、详细设计

### 4.1 文件结构

```
src/
├── types.ts      (+4 行) 追加 Group 类型
├── db.ts         (+120 行) 新增 groups 表、CRUD 方法、健康状态更新、自动迁移
├── health.ts     (新增 ~70 行) 健康检查循环
├── auth.ts       (新增 ~50 行) 认证中间件
├── admin.ts      (新增 ~180 行) 管理 API 路由
├── balancer.ts   (不变)
├── proxy.ts      (+8 行) 被动检查 + 出站鉴权修复
└── index.ts      (+40 行) 路由集成 + 启动串联
```

预计新增约 **470 行**，改造后总计约 **730 行**。

### 4.2 types.ts — 新增 Group + UpstreamUpdate 类型

```typescript
// 追加到现有文件尾部

export type Group = {
  name: string;
  api_key: string;
  description: string;
  created_at: string;
  updated_at: string;
};

// updateUpstream 部分更新时允许的字段白名单
export type UpstreamUpdate = Pick<
  Upstream,
  'name' | 'base_url' | 'api_key' | 'weight' | 'priority' | 'is_active' | 'group' | 'health_check_path'
>;
```

### 4.3 db.ts — 新增方法

#### 4.3.1 新增 `groups` 表

```sql
CREATE TABLE IF NOT EXISTS `groups` (
    name        TEXT PRIMARY KEY,
    api_key     TEXT DEFAULT '',
    description TEXT DEFAULT '',
    created_at  TEXT DEFAULT (datetime('now')),
    updated_at  TEXT DEFAULT (datetime('now'))
);
```

> `groups` 加了反引号——`group` 是 SQL 保留字，保持与 `upstreams.group` 一致的引用方式。

#### 4.3.2 自动迁移 `migrateGroups()`

```typescript
export function migrateGroups(): void {
  const db = getDb();
  // 确保 default group 存在
  db.run(`INSERT OR IGNORE INTO \`groups\` (name) VALUES ('default')`);
  // 从 upstreams 表扫描所有 group 值，创建缺失的记录
  db.run(`
    INSERT OR IGNORE INTO \`groups\` (name)
    SELECT DISTINCT \`group\` FROM upstreams
    WHERE \`group\` NOT IN (SELECT name FROM \`groups\`)
  `);
}
```

执行时机：初始化建表后、服务启动前。

#### 4.3.3 新增方法清单

| 方法签名 | 用途 | 调用方 |
|----------|------|--------|
| `createUpstream(data)` → `Upstream` | 插入 + 校验 `base_url` 去尾斜杠 + 校验 group 存在 | admin.ts |
| `getUpstream(id)` → `Upstream \| null` | 单选 | admin.ts |
| `listUpstreams(group?)` → `Upstream[]` | 列表，支持 `?group=` 过滤 | admin.ts |
| `updateUpstream(id, data)` → `Upstream \| null` | 部分更新 | admin.ts |
| `deleteUpstream(id)` → `boolean` | 软删除（SET `deleted_at = datetime('now')`） | admin.ts |
| `markUpstreamHealth(id, healthy, errorMsg?)` | 设置健康状态 + 错误信息 | health.ts |
| `updateSuccessCountAtomic(id)` | 原子 SQL：`SET consecutive_success = consecutive_success + 1` | health.ts |
| `resetAllConsecutiveSuccess()` | 启动时将所有 upstream 的 consecutive_success 归零 | health.ts |
| `listAllActiveUpstreams()` → `Upstream[]` | 所有未删除的 upstream | health.ts |
| `getGroup(name)` → `Group \| null` | 单组查询 | auth.ts, admin.ts |
| `listGroups()` → `Group[]` | 组列表 | admin.ts |
| `createGroup(name, apiKey?, desc?)` → `Group` | 创建组 | admin.ts, migrateGroups |
| `updateGroup(name, data)` → `Group \| null` | 更新组 | admin.ts |
| `deleteGroup(name)` → `boolean` | 仅空组可删（有 upstream 引用时拒绝） | admin.ts |
| `migrateGroups()` → `void` | 启动时自动扫描创建缺失组 | index.ts |
| `countGroupUpstreams(name)` → `{ total: number, healthy: number }` | 组统计数 | admin.ts |

#### 4.3.4 `listUpstreams` 查询逻辑

```typescript
export function listUpstreams(group?: string): Upstream[] {
  const db = getDb();
  if (group) {
    return db.query<Upstream, [string]>(
      `SELECT ... FROM upstreams WHERE \`group\` = ? AND deleted_at IS NULL ORDER BY priority DESC`,
    ).all(group);
  }
  return db.query<Upstream, []>(
    `SELECT ... FROM upstreams WHERE deleted_at IS NULL ORDER BY priority DESC`,
  ).all();
}
```

#### 4.3.5 `updateUpstream` 部分更新逻辑

`updateUpstream` 使用白名单字段动态 SQL，复用创建时的校验逻辑（base_url 合法性 + group 自动创建）。

```typescript
export function updateUpstream(id: string, data: Partial<UpstreamUpdate>): Upstream | null {
  const db = getDb();
  const fields: string[] = [];
  const values: (string | number)[] = [];

  // 校验：base_url 变更时检查合法性 + 去尾斜杠
  if ('base_url' in data && data.base_url) {
    try {
      const parsed = new URL(data.base_url);
      data.base_url = parsed.toString().replace(/\/+$/, '');
    } catch {
      throw new Error('Invalid base_url');
    }
  }

  // group 变更时自动创建不存在的组（与创建行为一致）
  if ('group' in data && data.group) {
    if (!getGroup(data.group)) {
      createGroup(data.group);
    }
  }

  // 白名单可更新字段（与 UpstreamUpdate 类型对齐）
  const allowed: (keyof UpstreamUpdate)[] = ['name', 'base_url', 'api_key', 'weight', 'priority', 'is_active', 'group', 'health_check_path'];
  for (const key of allowed) {
    if (key in data) {
      fields.push(`\`${key}\` = ?`);
      values.push((data as any)[key] as string | number);
    }
  }

  if (fields.length === 0) return getUpstream(id);

  fields.push('updated_at = datetime(\'now\')');
  values.push(id);

  db.run(`UPDATE upstreams SET ${fields.join(', ')} WHERE id = ? AND deleted_at IS NULL`, ...values);
  return getUpstream(id);
}
```

### 4.4 health.ts — 健康检查循环

#### 4.4.1 核心循环

```typescript
import { listAllActiveUpstreams, markUpstreamHealth, updateSuccessCountAtomic, resetAllConsecutiveSuccess } from './db';
import type { Upstream } from './types';

const INTERVAL = parseInt(process.env.HEALTH_CHECK_INTERVAL || '15000');
const TIMEOUT = 5_000;
const RECOVERY_THRESHOLD = 3;

export async function startHealthCheckLoop(): Promise<void> {
  // 重启后将所有 upstream 的连续成功计数归零，避免过时状态影响路由决策。
  // (healthy 保持不变——第一轮检查后会覆盖，归零确保恢复门限重新积累)
  resetAllConsecutiveSuccess();

  const runOnce = async () => {
    try {
      const upstreams = listAllActiveUpstreams();
      await Promise.allSettled(upstreams.map(u => checkUpstream(u)));
    } catch (err) {
      console.error('Health check cycle error:', err);
    }
    setTimeout(runOnce, INTERVAL);
  };

  // ponytail: 启动时立即跑第一轮，不等待。upstream 初始 healthy=0，
  // 第一轮完成前请求会返回 503，是一种合理降级。
  runOnce();
}

// ponytail: checkUpstream 导出便于单元测试，fetchFn 参数支持 DI mock。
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
        markUpstreamHealth(upstream.id, true);
      } else {
        // ponytail: 使用原子 SQL 递增避免并发覆盖
        updateSuccessCountAtomic(upstream.id);
      }
    } else {
      markUpstreamHealth(upstream.id, false, `HTTP ${resp.status}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    markUpstreamHealth(upstream.id, false, msg);
  }
}
```

> 对比原设计的变化：
> - `checkUpstream` 现在**导出**，且接受可选 `fetchFn` 参数用于单元测试注入 mock fetch
> - 使用 `updateSuccessCountAtomic`（原子 SQL `SET consecutive_success = consecutive_success + 1`）替代先读后写，消除读写竞态
> - 启动时调用 `resetAllConsecutiveSuccess()` 避免过时状态
> - `manualCheck` 也使用同一个导出的 `checkUpstream`，无需单独定义

#### 4.4.2 手动检查

```typescript
import { getUpstream } from './db';

export async function manualCheck(upstreamId: string): Promise<{ healthy: boolean; error?: string }> {
  const upstream = getUpstream(upstreamId);
  if (!upstream) return { healthy: false, error: 'Upstream not found' };

  await checkUpstream(upstream);
  const updated = getUpstream(upstreamId);
  return { healthy: updated?.healthy === 1, error: updated?.last_error };
}
```

> 使用静态 import 而非动态 `import()`——`db.ts` 不依赖 `health.ts`，无循环依赖风险。

#### 4.4.3 时序图

```
T=0s    启动 → runOnce() 立即执行 ← 第一轮
         │
         ├── upstreamA (1s) ✓ → consecutive=1
         ├── upstreamB (8s) ✗ → healthy=0 (timeout)
         └── upstreamC (3s) ✓ → consecutive=1
         │
T=max(慢) ≈ 8s（upstreamB 超时）→ 全部完成
         │
         +15s ← setTimeout
         │
T=23s   runOnce() 第二轮
         ├── upstreamA (1s) ✓ → consecutive=2
         ├── upstreamB (1s) ✓ → consecutive=1 ← 恢复计数重置
         └── upstreamC (1s) ✓ → consecutive=2
         │
T=24s   ...
```

### 4.5 auth.ts — 认证中间件

#### 4.5.1 管理 API 认证（Layer 1）

```typescript
const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || process.env.ADMIN_PASSWORD)!;
// 注：main() 已确保 ADMIN_TOKEN 非空

export function requireAdminAuth(req: Request): Response | null {
  const auth = req.headers.get('authorization');
  if (!auth) return unauthorizedResponse();

  const [scheme, token] = auth.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    return unauthorizedResponse();
  }

  if (token !== ADMIN_TOKEN) return unauthorizedResponse();
  return null; // 认证通过
}

function unauthorizedResponse(): Response {
  return new Response(
    JSON.stringify({ error: { message: 'Unauthorized', type: 'authentication_error', code: 401 } }),
    { status: 401, headers: { 'content-type': 'application/json' } },
  );
}
```

#### 4.5.2 代理入站认证（Layer 2）

```typescript
export function requireGroupAccess(req: Request, group: Group): Response | null {
  const auth = req.headers.get('authorization');
  if (!auth) return unauthorizedResponse();

  const [scheme, token] = auth.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    return unauthorizedResponse();
  }

  // Master Key 放行
  if (token === ADMIN_TOKEN) return null;

  // Group 设了 key → 校验
  if (group.api_key) {
    if (token === group.api_key) return null;
    return unauthorizedResponse();
  }

  // 空 key group → 必须用 Master Key（已失败）
  return unauthorizedResponse();
}
```

> **认证错误统一格式：** group 不存在、key 错误、缺少 header，全部返回相同 401 格式。防止枚举攻击。

### 4.6 admin.ts — 管理 API 路由

#### 4.6.1 路由 dispatch

```typescript
import { requireAdminAuth } from './auth';
import type { Upstream, Group } from './types';

export function handleAdminRequest(req: Request, url: URL): Promise<Response> | Response {
  const authErr = requireAdminAuth(req);
  if (authErr) return authErr;

  const path = url.pathname.slice('/admin'.length); // 去除 /admin 前缀
  const method = req.method;

  // /admin/health
  if (path === '/health' && method === 'GET')
    return handleHealthOverview(req, url);

  // /admin/groups 集合
  if (path === '/groups' || path === '/groups/') {
    if (method === 'GET') return handleListGroups(req);
    if (method === 'POST') return handleCreateGroup(req);
    return methodNotAllowedResponse();
  }

  // /admin/groups/:name
  const groupDetailMatch = path.match(/^\/groups\/([^/]+)$/);
  if (groupDetailMatch) {
    const name = groupDetailMatch[1];
    if (method === 'GET') return handleGetGroup(name);
    if (method === 'PATCH') return handleUpdateGroup(req, name);
    if (method === 'DELETE') return handleDeleteGroup(name);
    return methodNotAllowedResponse();
  }

  // /admin/upstreams/:id/check
  const checkMatch = path.match(/^\/upstreams\/([^/]+)\/check$/);
  if (checkMatch && method === 'POST')
    return handleManualCheck(checkMatch[1]);

  // /admin/upstreams/:id
  const detailMatch = path.match(/^\/upstreams\/([^/]+)$/);
  if (detailMatch) {
    const id = detailMatch[1];
    if (method === 'GET') return handleGetUpstream(id);
    if (method === 'PATCH') return handleUpdateUpstream(req, id);
    if (method === 'DELETE') return handleDeleteUpstream(id);
    return methodNotAllowedResponse();
  }

  // /admin/upstreams 集合
  if (path === '/upstreams' || path === '/upstreams/') {
    if (method === 'GET') return handleListUpstreams(req, url);
    if (method === 'POST') return handleCreateUpstream(req);
    return methodNotAllowedResponse();
  }

  return notFoundResponse();
}
```

#### 4.6.2 创建 upstream 校验逻辑

```typescript
async function handleCreateUpstream(req: Request): Promise<Response> {
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return badRequestResponse('Invalid JSON body'); }

  // 必填字段
  if (!body.name || typeof body.name !== 'string') return badRequestResponse('name is required');
  if (!body.base_url || typeof body.base_url !== 'string') return badRequestResponse('base_url is required');

  // base_url 校验 + 去尾斜杠
  let baseUrl: string;
  try {
    const parsed = new URL(body.base_url);
    baseUrl = parsed.toString().replace(/\/+$/, '');
  } catch {
    return badRequestResponse('base_url is not a valid URL');
  }

  // 唯一性校验（由 SQL UNIQUE 约束兜底，此处做前置检查）
  // group 合法性校验
  const group = (body.group as string) || 'default';
  if (!/^[a-zA-Z0-9_-]+$/.test(group)) {
    return badRequestResponse('group must match [a-zA-Z0-9_-]');
  }
  // group 不存在则自动创建
  if (!getGroup(group)) {
    createGroup(group);
  }

  const upstream = createUpstream({
    id: crypto.randomUUID(),
    name: body.name,
    group,
    base_url: baseUrl,
    api_key: (body.api_key as string) || '',
    weight: typeof body.weight === 'number' ? body.weight : 1,
    priority: typeof body.priority === 'number' ? body.priority : 0,
    is_active: 1,
    healthy: 0,
    health_check_path: (body.health_check_path as string) || '/v1/models',
    consecutive_success: 0,
    last_error: '',
  });

  return new Response(JSON.stringify(upstream), {
    status: 201,
    headers: { 'content-type': 'application/json' },
  });
}
```

#### 4.6.3 健康总览

```typescript
function handleHealthOverview(req: Request, url: URL): Response {
  const groupFilter = url.searchParams.get('group') || undefined;
  const all = listUpstreams(groupFilter);
  const total = all.length;
  const healthy = all.filter(u => u.healthy === 1).length;
  const unhealthy = all.filter(u => u.healthy === 0);
  const groups = listGroups().map(g => {
    const count = countGroupUpstreams(g.name);
    return { name: g.name, ...count };
  });

  return new Response(JSON.stringify({
    total,
    healthy,
    unhealthy: total - healthy,
    groups,
    unhealthy_upstreams: groupFilter ? unhealthy.map(u => ({
      id: u.id, name: u.name, last_error: u.last_error, last_health_check: u.last_health_check,
    })) : undefined,
  }), {
    headers: { 'content-type': 'application/json' },
  });
}
```

> 相比最小设计的扩展：
> - `groups` 数组：每个组的总数/健康数，便于 UI 展示组维度聚合
> - `unhealthy_upstreams`：当前不健康 upstream 的详情列表（仅在指定 `?group=` 过滤时返回，避免全量数据爆涨）
> - 管理员可通过此接口一次性了解全局健康状态，无需在多个 API 间手动关联

### 4.7 proxy.ts — 被动检查 + 出站鉴权修复

#### 4.7.1 出站 Authorization 修复

```typescript
// 替换原 buildRequestHeaders 函数末尾
if (upstream.api_key) {
  headers.set('authorization', `Bearer ${upstream.api_key}`);
} else {
  headers.delete('authorization'); // ← 不透传 group key 到 upstream
}
```

#### 4.7.2 被动检查触发

在 `forwardRequest` 的 catch 块中非 AbortError 分支追加：

```typescript
// 被动健康检查：网络错误时立即标记不健康
// ponytail: 仅网络错误触发，HTTP 4xx/5xx 不触发——防止 rate limit 等瞬时问题导致抖动
markUpstreamHealth(upstream.id, false, err instanceof Error ? err.message : String(err));
```

需要导入 `markUpstreamHealth`，注意循环依赖问题：`proxy.ts → db.ts → proxy.ts`。`markUpstreamHealth` 在 `db.ts` 中，`proxy.ts` 导入 `db.ts` 不会产生循环（db.ts 不依赖 proxy.ts）。

### 4.8 index.ts — 路由集成 + 启动串联

#### 4.8.1 完整 `main()`

```typescript
import { initDb, migrateGroups } from './src/db';
import { startHealthCheckLoop } from './src/health';
import { handleAdminRequest } from './src/admin';
import { requireGroupAccess } from './src/auth';
import { getGroup } from './src/db';
// ... 其余 import

const PORT = parseInt(process.env.PORT || '8000');

function main() {
  const adminToken = process.env.ADMIN_TOKEN || process.env.ADMIN_PASSWORD;
  if (!adminToken) {
    console.error('✗ ADMIN_TOKEN or ADMIN_PASSWORD must be set. Refusing to start.');
    process.exit(1);
  }

  try {
    initDb();
  } catch (err) {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  }

  // 自动迁移 groups 记录（必须在健康检查之前执行）
  migrateGroups();

  // 启动健康检查循环（后台运行。内部会重置 consecutive_success，
  // 避免重启后过时状态导致路由到已不可用的 upstream）
  startHealthCheckLoop();

  const server = Bun.serve({ port: PORT, fetch: handleRequest });
  console.log(`↑ LLM Upstream Proxy running on http://localhost:${PORT}`);

  process.on('SIGTERM', () => {
    console.log('Shutting down gracefully...');
    server.stop();
    process.exit(0);
  });
  process.on('SIGINT', () => process.emit('SIGTERM'));
}

main();
```

#### 4.8.2 `handleRequest` 路由分发

```typescript
async function handleRequest(req: Request): Promise<Response> {
  const url = new URL(req.url);

  // 健康探针
  if (url.pathname === '/health' && req.method === 'GET') {
    return new Response(JSON.stringify({ status: 'ok' }), {
      headers: { 'content-type': 'application/json' },
    });
  }

  // 管理 API（同时处理 /admin 和 /admin/，缺乏尾斜杠时补上）
  if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
    if (url.pathname === '/admin') {
      url.pathname = '/admin/';
    }
    return handleAdminRequest(req, url);
  }

  // 分组路由：/:group/v1/*
  const groupMatch = url.pathname.match(/^\/([a-zA-Z0-9_-]+)\/v1\//);
  if (groupMatch) {
    return handleGroupRoute(req, url, groupMatch[1]);
  }

  // 默认组：/v1/*
  if (url.pathname.startsWith('/v1/')) {
    return handleGroupRoute(req, url, 'default');
  }

  return new Response(
    JSON.stringify({ error: { message: 'Not Found', type: 'not_found', code: 404 } }),
    { status: 404, headers: { 'content-type': 'application/json' } },
  );
}
```

#### 4.8.3 分组代理路由

```typescript
async function handleGroupRoute(req: Request, url: URL, groupName: string): Promise<Response> {
  // Step 1: Group 存在性检查
  const group = getGroup(groupName);
  if (!group) {
    return new Response(
      JSON.stringify({ error: { message: 'Not Found', type: 'not_found', code: 404 } }),
      { status: 404, headers: { 'content-type': 'application/json' } },
    );
  }

  // Step 2: Layer 2 认证
  const authErr = requireGroupAccess(req, group);
  if (authErr) return authErr;

  // Step 3: Method 校验
  if (req.method !== 'POST') {
    return new Response(
      JSON.stringify({ error: { message: 'Method not allowed', type: 'invalid_request', code: 405 } }),
      { status: 405, headers: { 'content-type': 'application/json' } },
    );
  }

  // Step 4: 选 upstream
  const upstream = selectUpstream(groupName);
  if (!upstream) {
    return new Response(
      JSON.stringify({ error: { message: 'No healthy upstream', type: 'server_error', code: 503 } }),
      { status: 503, headers: { 'content-type': 'application/json' } },
    );
  }

  // Step 5: 转发
  return await forwardRequest(req, upstream);
}
```

---

## 五、实施步骤

建议按以下顺序逐个文件实现，每个文件完成后 `bun x tsc --noEmit` 验证类型检查。

| 步骤 | 文件 | 内容 | 验证方法 |
|------|------|------|---------|
| 1 | `src/types.ts` | 追加 Group 类型 | `tsc --noEmit`（不报错即可） |
| 2 | `src/db.ts` | 新增 groups 表、所有 CRUD 方法、自动迁移 | 底部加简单测试：建表→插入→查询→删除 |
| 3 | `src/auth.ts` | requireAdminAuth + requireGroupAccess | 写几个 case 测试 token 校验 |
| 4 | `src/health.ts` | 健康检查循环 + 手动检查 | 配合步骤 8 端到端验证 |
| 5 | `src/proxy.ts` | 被动检查 + Authorization 修复 | 配合步骤 8 验证 |
| 6 | `src/admin.ts` | 管理 API 路由 dispatch + 校验 | 配合步骤 8 curl 验证 |
| 7 | `index.ts` | 路由集成 + 启动串联 | `bun run index.ts` |
| 8 | 端到端验证 | 注册/查询/检查/认证 | 见第六节 |

### 实施顺序说明

```
步骤 1-2 (类型+数据库) ─→ 步骤 3 (认证) ─→ 步骤 4 (健康检查)
                                            ↓
                        ┌───────────────────┘
                        ▼
                   步骤 5 (proxy 改造)
                        ↓
                   步骤 6 (管理 API) ─→ 步骤 7 (index.ts 集成) ─→ 步骤 8 (验证)
```

步骤 1-4 可以并行实现（无交叉依赖），步骤 5 依赖步骤 4 的被动检查方法，步骤 6 依赖步骤 3 的认证。步骤 7 最后将所有模块串联。

---

## 六、验证方案

### 6.1 启动验证

```bash
# 1. 无 ADMIN_TOKEN 启动应拒绝
bun run index.ts
# 预期：✗ ADMIN_TOKEN or ADMIN_PASSWORD must be set. Refusing to start.

# 2. 正常启动
ADMIN_TOKEN=dev-test bun run index.ts
# 预期：↑ LLM Upstream Proxy running on http://localhost:8000

# 3. 验证健康探针（回归）
curl http://localhost:8000/health
# 预期：{"status":"ok"}

# 4. 验证管理 API 认证（无 token 应拒绝）
curl http://localhost:8000/admin/health
# 预期：401 {"error":{"message":"Unauthorized",...}}

# 5. 验证管理 API 认证（有 token 应放行）
curl http://localhost:8000/admin/health \
  -H "Authorization: Bearer dev-test"
# 预期：200 {"total":0,"healthy":0,"unhealthy":0}
```

### 6.2 Upstream CRUD 验证

```bash
# 6. 创建 upstream
curl -X POST http://localhost:8000/admin/upstreams \
  -H "Authorization: Bearer dev-test" \
  -H "Content-Type: application/json" \
  -d '{"name":"test-1","base_url":"http://localhost:11434","group":"default"}'
# 预期：201 创建成功，healthy=0

# 7. 列出 upstream
curl http://localhost:8000/admin/upstreams \
  -H "Authorization: Bearer dev-test"
# 预期：200 upstream 数组

# 8. 查看单个 upstream
curl http://localhost:8000/admin/upstreams/<id> \
  -H "Authorization: Bearer dev-test"
# 预期：200 详情

# 9. 更新 upstream
curl -X PATCH http://localhost:8000/admin/upstreams/<id> \
  -H "Authorization: Bearer dev-test" \
  -H "Content-Type: application/json" \
  -d '{"weight":5,"priority":10}'
# 预期：200 更新后的对象

# 10. 删除 upstream（软删除）
curl -X DELETE http://localhost:8000/admin/upstreams/<id> \
  -H "Authorization: Bearer dev-test"
# 预期：204 No Content

# 11. 验证 list 不再包含已删除
curl http://localhost:8000/admin/upstreams \
  -H "Authorization: Bearer dev-test"
# 预期：空数组（或无此 id 的记录）
```

### 6.3 分组路由 + Group API Key 验证

```bash
# 12. 创建 group
curl -X POST http://localhost:8000/admin/groups \
  -H "Authorization: Bearer dev-test" \
  -H "Content-Type: application/json" \
  -d '{"name":"llama","api_key":"sk-llama-key"}'
# 预期：201

# 13. 查看 groups 列表
curl http://localhost:8000/admin/groups \
  -H "Authorization: Bearer dev-test"
# 预期：200，包含 llama group

# 14. 创建 upstream 属于 llama group
curl -X POST http://localhost:8000/admin/upstreams \
  -H "Authorization: Bearer dev-test" \
  -H "Content-Type: application/json" \
  -d '{"name":"llama-1","base_url":"http://localhost:11434","group":"llama"}'
# 预期：201

# 15. 测试代理认证——错误的 key
curl -X POST http://localhost:8000/llama/v1/chat/completions \
  -H "Authorization: Bearer wrong-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"test","messages":[{"role":"user","content":"hi"}]}'
# 预期：401

# 16. 测试代理认证——正确的 group key
curl -X POST http://localhost:8000/llama/v1/chat/completions \
  -H "Authorization: Bearer sk-llama-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"test","messages":[{"role":"user","content":"hi"}]}'
# 预期：转发成功或 503（取决于 mock 是否运行）

# 17. 测试 Master Key 放行
curl -X POST http://localhost:8000/llama/v1/chat/completions \
  -H "Authorization: Bearer dev-test" \
  -H "Content-Type: application/json" \
  -d '{"model":"test","messages":[{"role":"user","content":"hi"}]}'
# 预期：与 16 相同结果

# 18. 测试默认组降级
curl -X POST http://localhost:8000/v1/chat/completions \
  -H "Authorization: Bearer dev-test" \
  -H "Content-Type: application/json" \
  -d '{"model":"test","messages":[{"role":"user","content":"hi"}]}'
# 预期：路由到 default 组，转发或 503

# 19. 测试不存在的 group
curl -X POST http://localhost:8000/nonexistent/v1/chat/completions \
  -H "Authorization: Bearer dev-test"
# 预期：404
```

### 6.4 健康检查验证

```bash
# 20. 查看健康总览
curl http://localhost:8000/admin/health \
  -H "Authorization: Bearer dev-test"
# 预期：{"total":1,"healthy":0,"unhealthy":1}（新创建的 healthy=0）

# 21. 启动一个 mock upstream 后等待健康检查运行
bun run scripts/mock-upstream.ts &
# 等待 15s 内健康检查完成

# 22. 确认 healthy 变为 1
curl http://localhost:8000/admin/health \
  -H "Authorization: Bearer dev-test"
# 预期：{"total":1,"healthy":1,"unhealthy":0}

# 23. 停掉 mock，等待被动检查或主动检查标记 unhealthy
# 预期：healthy 变为 0

# 24. 手动健康检查
curl -X POST http://localhost:8000/admin/upstreams/<id>/check \
  -H "Authorization: Bearer dev-test"
# 预期：200 {"healthy":true/false, "error":"..."}
```

### 6.5 取消传播回归验证

```bash
# 25. 回归验证 Phase 1 的取消传播
# （使用 mock slow upstream，发起 stream=true 请求，Ctrl+C 中断）
curl http://localhost:8000/v1/chat/completions \
  -H "Authorization: Bearer dev-test" \
  -H "Content-Type: application/json" \
  -d '{"model":"test","messages":[{"role":"user","content":"hi"}],"stream":true}'
# 按 Ctrl+C → 服务端日志应显示 "× abort"
```

### 6.6 默认 group 空 key 访问验证

```bash
# 26. 验证 default group 空 key → 必须用 ADMIN_TOKEN
curl -X POST http://localhost:8000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer some-random-key" \
  -d '{"model":"test","messages":[{"role":"user","content":"hi"}]}'
# 预期：401（default 无 api_key，必须用 ADMIN_TOKEN）

### 6.7 Group CRUD + 删除约束验证

```bash
# 27. 创建空 group
curl -X POST http://localhost:8000/admin/groups \
  -H "Authorization: Bearer dev-test" \
  -H "Content-Type: application/json" \
  -d '{"name":"empty-group"}'
# 预期：201

# 28. 创建有引用的 group
curl -X POST http://localhost:8000/admin/upstreams \
  -H "Authorization: Bearer dev-test" \
  -H "Content-Type: application/json" \
  -d '{"name":"ref-test","base_url":"http://localhost:9999","group":"empty-group"}'
# 预期：201（upstream 引用 empty-group）

# 29. 删除有引用的 group（应拒绝）
curl -X DELETE http://localhost:8000/admin/groups/empty-group \
  -H "Authorization: Bearer dev-test"
# 预期：409 Conflict

# 30. 先删除上游再删除 group（应允许）
curl -X DELETE http://localhost:8000/admin/upstreams/<ref-id> \
  -H "Authorization: Bearer dev-test"
# 预期：204

curl -X DELETE http://localhost:8000/admin/groups/empty-group \
  -H "Authorization: Bearer dev-test"
# 预期：204
```

---

## 七、边界场景

| 场景 | 预期行为 | 验证方法 |
|------|---------|---------|
| 创建 upstream 时 group 不存在 | 自动创建空 key group，再创建 upstream | Step 12 后 Step 14 自动完成 |
| 删除有 upstream 引用的 group | 409 Conflict | curl DELETE 应返回 409 |
| 删除空 group | 204 No Content | 先删 upstream，再删 group |
| group 未设 key + 非 ADMIN_TOKEN 请求 | 401 | 见 Step 26 |
| 所有 upstream unhealthy | 503 | 手动设 healthy=0，请求代理 API |
| 健康检查上游超时 | healthy=0, last_error 记录 | 找慢 upstream 测试 |
| 连续 2 次成功 + 第 3 次失败 | 不恢复，计数重置 | 通过 mock 控制返回状态 |
| BASE_URL 末尾带 `/` | 自动去尾，不触发错误 | 创建时带斜杠，验证存储无斜杠 |
| 更新 `api_key` 为空字符串 | 清空 api_key | 更新后出站不应带 Authorization |
| 更新 `base_url` 为非法 URL | 400 Bad Request | PATCH 带非法 URL |
| 401 请求不暴露原因 | 固定格式 + body | 不同错误场景返回体一致 |
| 并发请求不影响的健康检查 | 正常转发 | 正常请求 + 健康检查同时运行 |
| 被动检查触发后随即主动检查成功 | healthy 恢复 | 被动→0，下一轮主动→重新计数 |
| `/v1/*` 无认证请求 | 401 | curl 不带 Authorization header |
| `/admin` 无尾斜杠 | 302/正常处理 | curl `http://localhost:8000/admin` |
| 软删除的 upstream 再次用同 base_url 创建 | 允许（UNIQUE 不检查已删除行）| 删一个 → 同 URL 再创建 → 201 |
| 自动创建的 group 无 api_key | 访问该组必须用 ADMIN_TOKEN | 见 Step 26 |
| 健康检查第一轮完成前请求上游 | 返回 503（healthy 仍为 0） | 启动后立即请求 |

---

## 八、风险与注意事项

| 风险 | 影响 | 缓解 |
|------|------|------|
| 健康检查请求携带上游 api_key 可能产生额外 token 消耗 | 调用 `/v1/models` 消耗上游配额 | 选择轻量检查端点。部分上游 `/v1/models` 不消耗配额 |
| HTTP 503 等明确不可用信号不会被被动检查捕获 | 上游返回 503 但 healthy 仍为 1，直到下一轮主动检查 | 主动检查周期 15s 足够覆盖。如果运营中发现此窗口造成问题，可在 proxy.ts 中增加 "检测到 5xx → 调用 markUpstreamHealth" 的补充逻辑 |
| `markUpstreamHealth` 在 proxy.ts 的 catch 块中调用，可能触发多次 | 短时间内反复写 DB | `updateUpstreamHealth` 内部使用 `UPDATE` 写一条记录，SQLite WAL 模式 + busy_timeout 可处理写并发 |
| 创建 group 时自动创建的 group 无 api_key | 访问该组必须用 ADMIN_TOKEN | 创建 upstream 时若 group 无 key，输出 `console.warn` 提示管理员设置 key |
| Group API Key 明文存储 | DB 文件泄露可读取所有 key | 与 upstream.api_key 一致的处理策略——保持一致简洁性，将来如需要可统一加 hash |
| `migrateGroups()` 执行时机在 `startHealthCheckLoop()` 之前 | 健康检查扫描时 groups 表已就绪 | 执行顺序：`initDb()` → `migrateGroups()` → `startHealthCheckLoop()`，确保 groups 表先行 |
| `ADMIN_TOKEN` 作为 Master Key 在 Layer 2 中直接比较字符串 | 无 hash，进程内存中明文存在 | 与 Phase 1 的 API Key 处理一致。生产环境通过环境变量注入，进程级别隔离已足够 |
| 健康检查并发数过高（50+ upstream × 5s 超时） | 短时间内大量并发 fetch | `Promise.allSettled` 本身不限制并发，浏览器/host 连接限制会自然形成节流。如有需要可加并发限流（如 p-limit），当前阶段不引入 |
| `/v1/*` 从 Phase 1 无认证变为需要认证（breaking change） | 现有客户端升级后全部 401 | 文档 §1.5 已详细说明迁移步骤；建议在生产环境切换前先为 default group 设置 key |
| 更新 base_url 时未校验 URL 合法性 | 可能写入非法 base_url，转发时产生意外错误 | `updateUpstream` 中的 `new URL()` 校验已捕获非法输入，返回 400 |
| `ADMIN_TOKEN` 禁止启动但开发环境 friction | 首次使用者可能被拒绝启动 | 启动错误信息已明确提示变量名；文档 §1.5 提供了开发环境的示例值 |
| 被动检查写入 `last_error` 后立即被主动检查覆盖 | 短暂信息丢失（ms 级窗口） | 顺序写入不破坏数据一致性；两个写入最终都反映真实状态 |

---

## 九、与 Phase 1 的衔接

| Phase 1 预留标记 | Phase 2 处理方式 |
|-----------------|-----------------|
| index.ts 注释 `// Phase 2 预留：管理 API 路由` | 替换为真实的 `/admin/*` dispatch |
| index.ts 注释 `// Phase 2 预留：分组路由` | 替换为 `/:group/v1/*` 正则匹配 |
| proxy.ts 注释 `Phase 2 衔接标记：引入 Group API Key 后，出站 Authorization 逻辑需调整` | 实现空 api_key 时移除 Authorization |
| seed 脚本 | 不再需要——管理 API 可创建 upstream。但保留作为测试工具 |

### Phase 3/5 衔接标记

以下标记供后续 Phase 参考：

| 位置 | 标记 | 说明 |
|------|------|------|
| `auth.ts` | `// Phase 3: `requireAdminAuth` 需扩展为双通道（session cookie + Bearer token）` | Phase 3 管理 UI 需通过密码登录获取 session cookie |
| `auth.ts` | `// Phase 3: `requireGroupAccess` 可增加速率限制和 IP 绑定` | 如需防滥用，在认证放行后插入 rate limiter |
| `admin.ts` | `// Phase 3: 增加 OPTIONS 处理支持 CORS 预检` | 浏览器管理 UI 需要 CORS 支持 |
| `proxy.ts` | `// Phase 5: 在此处插入请求日志（upstream_id, model, status, duration_ms）` | 在转发完成前后记录日志 |
| `health.ts` | `// Phase 5: 在此处插入健康状态变化事件推送到 Webhook` | 当 healthy 从 0→1 或 1→0 时触发通知 |
| `index.ts` | `// Phase 3: ADMIN_PATH 可配置前缀` | 如需更改管理路径（已规划 `ADMIN_PATH` 环境变量） |

---

## 十、参考来源

- `docs/1-详细需求记录.md` — 需求规格（health 需求 H-01~07、admin 需求 A-01~11、认证架构 3.3）
- `docs/2-路线图.md` — Phase 2 范围、交付物清单、待讨论问题
- `docs/3-group-api-key设计.md` — Group API Key 三层认证结构、数据模型、认证流程
- `docs/4-Phase-1-核心代理骨架实施方案.md` — Phase 1 实现细节、设计决策、预留接口标记
- `src/types.ts` — 现有类型定义
- `src/db.ts` — 现有数据库方法
- `src/proxy.ts` — 现有转发逻辑
- `index.ts` — 现有路由和启动逻辑
