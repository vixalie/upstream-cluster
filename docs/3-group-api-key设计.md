# Group API Key 设计

> 为 LLM Upstream Proxy 的每个 group 引入独立的 API Key，形成三层认证体系。

---

## 修订记录

| 日期 | 版本 | 内容 |
|------|------|------|
| 2026-06-22 | v1 | 初始版本，基于 Proposal 角色推演讨论产出 |

---

## 一、背景与目标

### 1.1 问题

LLM Upstream Proxy 目前的设计中：

- Group 只是 upstream 表中的一个文本标签（纯分组用途），没有独立的实体和配置
- 代理 API（`/v1/chat/completions` 等）默认**无强制鉴权**——只要有服务 URL 任何人都能调用
- 仅有的认证是管理 API 的 `ADMIN_PASSWORD`/`ADMIN_TOKEN`，不保护代理层

公网部署时这个问题尤其尖锐：代理 URL 暴露后，任何人都可以免费使用背后的 LLM 算力。

### 1.2 目标

1. **为每个 group 引入独立 API Key**——客户端访问特定 group 时必须携带正确的密钥
2. **保持三层认证分离**——管理认证、代理认证、上游认证各司其职
3. **向后兼容**——现有无认证的工作流能平滑过渡
4. **管理简洁**——管理员用一个凭据即可管理一切（master key 设计）

### 1.3 成功标准

- [ ] 新建 group 时有独立 API Key，客户端需携带此 key 才能访问
- [ ] 管理员可用 `ADMIN_TOKEN` 访问任何 group（master key）
- [ ] group 未设 key 时，必须用 `ADMIN_TOKEN` 才能访问（防裸奔）
- [ ] 转发 upstream 时自动替换/移除 Authorization，不透传 group key
- [ ] 管理 API 可以创建/查看/更新/删除 group 及其 key
- [ ] 创建 upstream 时若 group 不存在，自动创建（api_key 为空）

---

## 二、推演过程

### 2.1 方向 A：Group 独立实体 + 双层 API Key（选定）

**核心思路**：Group 从"标签"变为独立实体，拥有自己的 `api_key`。客户端访问 `/:group/v1/*` 时验证该 key，转发时再替换为 upstream 的 api_key。

```
客户端 → 代理验证 group key → 选 upstream → 替换 Authorization → 转发到 upstream
         ↑ 入站认证（新增）                     ↑ 出站鉴权（原有）
```

**优点：**
- 真正的多租户能力——不同 group 可给不同团队使用
- 客户端只需知道一个 group key，背后的 upstream 切换对客户端透明
- 入站认证和出站鉴权分离，职责清晰

**代价：**
- 需要新增 groups 表 + Group CRUD
- 路由逻辑增加认证步骤
- 管理 UI 需扩展

### 2.2 方向 B：仅 Upstream 级别 API Key（当前设计，否决）

维持现状，代理不验证客户端身份，只做透传/覆盖。

**否决理由**：公网部署无认证意味着任何人都能用代理背后的 LLM 算力，不符合安全要求。

### 2.3 方向 C：Group API Key 放在 upstream 表（否决）

不新增 groups 表，而是在 upstreams 表中加一个 `group_api_key` 字段（同组共享）。

**否决理由**：
- 同一个 key 在多个记录中重复存储，修改时需要更新所有同组 upstream
- 无法扩展 group 的其他属性（description、rate limit 等）
- 数据一致性风险

### 2.4 分支 A vs 分支 B：设 key 后 ADMIN_TOKEN 是否还可用

| 分支 | 逻辑 | 选用 |
|------|------|------|
| **A：Master Key** | group 设 key 后，group key 和 ADMIN_TOKEN 都能访问 | ✅ **选定** |
| B：隔离 | group 设 key 后，只有 group key 能访问，ADMIN_TOKEN 不行 | ❌ 否决 |

**选定理由**：
- ADMIN_TOKEN 已经能管理一切（增删改查 upstream），多一个"能访问代理 API"没有本质变化
- 管理员 curl 调试时不需要查 group key，直接带 ADMIN_TOKEN 即可
- 如果真要隔离，不给 group 设 key 即可——那只有 ADMIN_TOKEN 能访问，等于未对外开放

---

## 三、数据模型

### 3.1 新增 `groups` 表

```sql
CREATE TABLE groups (
    name        TEXT PRIMARY KEY,         -- 'llama', 'qwen', 'default'
    api_key     TEXT DEFAULT '',          -- 空 = 使用 ADMIN_TOKEN 兜底
    description TEXT DEFAULT '',
    created_at  TEXT DEFAULT (datetime('now')),
    updated_at  TEXT DEFAULT (datetime('now'))
);
```

### 3.2 `upstreams.group` 字段语义变化

| 维度 | 旧语义 | 新语义 |
|------|--------|--------|
| 类型 | 纯文本标签 | 对 groups 表的逻辑引用 |
| 存在性 | 隐式定义 | group 必须在 groups 表中存在（自动创建或手动创建） |
| 删除行为 | 最后一条 upstream 删除后 group 消失 | group 保留（key 配置不丢） |
| 约束 | 无 | 不设外键约束，业务逻辑保证一致性 |

### 3.3 启动时自动迁移

```sql
-- 扫描所有 upstream 的 group 值，在 groups 表中创建不存在的记录
INSERT OR IGNORE INTO groups (name) VALUES ('default');
INSERT OR IGNORE INTO groups (name)
  SELECT DISTINCT `group` FROM upstreams
  WHERE `group` NOT IN (SELECT name FROM groups);
```

---

## 四、认证体系（三层）

### 4.1 三层总览

```
┌──────────────────────────────────────────────┐
│ Layer 1: 管理 API 认证                         │
│   ADMIN_PASSWORD / ADMIN_TOKEN                │
│   保护 /admin/*（谁可以管理代理）              │
├──────────────────────────────────────────────┤
│ Layer 2: 代理入站认证 ← 本次新增               │
│   Group API Key / ADMIN_TOKEN (master key)    │
│   保护 /:group/v1/*（谁可以用这个组）         │
├──────────────────────────────────────────────┤
│ Layer 3: 代理出站鉴权（原有）                  │
│   Upstream API Key                            │
│   保护 代理→upstream 的调用                   │
└──────────────────────────────────────────────┘
```

### 4.2 Layer 2 完整认证流程

```
客户端请求:
  POST /llama/v1/chat/completions
  Authorization: Bearer sk-xxx
                          │
                          ▼
┌─ Step 1: 路径解析 ─────────────────────────────┐
│   /llama/v1/chat/completions → group = "llama" │
│   /v1/chat/completions       → group = "default"│
└─────────────────────────────────────────────────┘
                          │
                          ▼
┌─ Step 2: Group 存在性检查 ──────────────────────┐
│   groups 表查 "llama"                           │
│   ├── 不存在 → 401 (统一格式，不暴露组是否存在)  │
│   └── 存在 → 继续                               │
└─────────────────────────────────────────────────┘
                          │
                          ▼
┌─ Step 3: 入站认证（关键逻辑） ─────────────────┐
│   group = groups.get("llama")                   │
│   clientKey = extractBearer(authHeader)         │
│                                                 │
│   if group.api_key != "":                       │
│       // 专用 key 模式                          │
│       if clientKey == group.api_key             │
│       or clientKey == ADMIN_TOKEN:              │
│           放行                                   │
│       else:                                     │
│           401                                   │
│   else:                                         │
│       // 兜底模式：必须用 ADMIN_TOKEN           │
│       if clientKey == ADMIN_TOKEN:              │
│           放行                                   │
│       else:                                     │
│           401                                   │
└─────────────────────────────────────────────────┘
                          │
                          ▼
┌─ Step 4: 选 Upstream ───────────────────────────┐
│   从 group="llama" + healthy + is_active 中选    │
│   ├── 无可用 → 503                              │
│   └── 选中 → 继续                               │
└─────────────────────────────────────────────────┘
                          │
                          ▼
┌─ Step 5: 出站鉴权 ──────────────────────────────┐
│   upstream.api_key != ""?                        │
│   ├── 是 → Authorization 替换为 upstream.api_key│
│   └── 否 → 移除 Authorization header            │
│         （不透传 group key 给 upstream）          │
└─────────────────────────────────────────────────┘
                          │
                          ▼
                    转发到 upstream
```

### 4.3 模型聚合 `/v1/models` 的认证

同样走 Layer 2 认证（与代理请求一致）。访问 `/:group/v1/models` 需要该 group 的 API Key 或 ADMIN_TOKEN。

### 4.4 管理 API 不受 Layer 2 影响

管理 API（`/admin/*`）走独立的 Layer 1 认证（ADMIN_PASSWORD / ADMIN_TOKEN），不会受 group API Key 的干扰。管理员始终使用管理凭据访问管理界面和 API。

---

## 五、API 变更

### 5.1 新增 Group 管理 API

```
POST   /admin/groups
  Body:    { "name": "llama", "api_key": "sk-xxx", "description": "Llama model group" }
  行为:    创建 group
  响应:    201 { name, api_key(创建时展示), description, created_at }

GET    /admin/groups
  查询:    ?has_upstream=true 过滤
  响应:    [{ name, upstream_count, healthy_count, has_key, description, created_at }]

GET    /admin/groups/:name
  响应:    { name, has_key, description, upstream_count, healthy_count, created_at, updated_at }

PATCH  /admin/groups/:name
  Body:    { "api_key": "new-sk-xxx", "description": "..." }
  行为:    更新字段。修改 api_key 后旧 key 立即失效
  响应:    200 更新后的对象

DELETE /admin/groups/:name
  行为:    有 upstream 引用时拒绝（409 Conflict）
          无 upstream 引用时直接删除
  响应:    204 No Content
```

### 5.2 创建 Upstream 时的自动创建逻辑

```
POST /admin/upstreams { "name": "...", "base_url": "...", "group": "llama" }

逻辑:
  1. 检查 groups 表是否存在 name = "llama"
  2. 不存在 → INSERT OR IGNORE INTO groups (name) VALUES ('llama')
              （api_key 为空，后续可通过 PATCH 设置）
  3. 继续创建 upstream
```

### 5.3 代理 API 新增 401 错误响应

当认证不通过时，返回统一格式：

```json
HTTP 401 Unauthorized
{
  "error": {
    "message": "Invalid API key",
    "type": "authentication_error",
    "code": 401
  }
}
```

无论 group 不存在、key 错误、还是缺少 Authorization header，返回统一格式。不区分具体原因，防止枚举攻击。

---

## 六、管理 UI 变化

### 6.1 嵌入现有页面

Group 管理不设独立页面，而是嵌入现有 upstream 管理页面：

- **上方 tab 栏**：每个 group 显示为一个 tab，tab 旁标注 key 状态图标
  - 🔑 绿色 = 已设 group key
  - 🔑 灰色 = 使用 ADMIN_TOKEN
- **下拉/小区域**：在 tab 栏或侧边展示"管理分组"折叠区域，展开后：
  - 列表展示所有 group（名称、upstream 数、key 状态）
  - 操作：设置 key / 重置 key / 删除（仅空 group 可删）
- **创建 upstream 表单**：group 下拉列表来自 `/admin/groups`，支持模糊搜索

### 6.2 API Key 的 UI 显示策略

| 操作 | 显示策略 |
|------|---------|
| 创建 group | 展示一次完整 key，提示"请立即保存" |
| 查看 group | 显示 `********`，不展示完整 key |
| 修改 key | 输入新值 → 确认 → 保存，旧 key 立即失效 |
| 重置 key | 自动生成新 key → 展示一次 |

---

## 七、迁移方案（从现有设计过渡）

### 7.1 向后兼容

现有项目如果已经配置了 upstream 但没有 group key，升级后的行为：

1. 启动时自动创建 `default` group 和所有已有 group（api_key 均为空）
2. 现有客户端访问 `/v1/*` 时——需携带 `ADMIN_TOKEN` 才能继续使用
3. 管理员可以决定是否给 group 设置专用 key

### 7.2 升级步骤

```
1. 更新代码，新增 groups 表
2. 启动时自动迁移（扫描 upstreams 表中的 group 值，创建对应 groups 记录）
3. 管理员用 ADMIN_TOKEN 继续工作
4.（可选）给各个 group 设置专用 API Key
```

### 7.3 回滚方案

如果升级后发现问题：

1. 停止服务
2. 删除 `groups` 表（`DROP TABLE groups`）
3. 回滚代码到旧版本
4. 重新启动

数据无损失——groups 表只记录了 key 配置，核心 upstream 数据都在 upstreams 表中。

---

## 八、风险清单

| 风险 | 影响 | 缓解措施 |
|------|------|---------|
| Group Key 泄露 | 未授权用户可访问该 group | 管理 API 支持随时更换 key |
| ADMIN_TOKEN 泄露 | 攻击者可访问所有 group + 管理 API | ADMIN_TOKEN 本就是最高权限凭据，泄露即需要重启更换 |
| Group 枚举 | 攻击者可探测哪些 group 存在 | 不存在/存在但 key 错误 → 统一返回 401，不区分 |
| 空 key + ADMIN_TOKEN 未设 | 代理 API 无任何认证 | 启动时校验：公网模式下如果 ADMIN_PASSWORD 未设且所有 group 无 key → 拒绝启动 |
| 性能影响 | 每次请求多一次 groups 表查询 | groups 表数据量极小（最多几十行），查询开销 < 1ms |
| 多客户端共享 group key | 无法区分具体是谁在调用 | v2 可考虑每个客户端独立 token |

---

## 九、决策记录

| 编号 | 决策 | 内容 |
|------|------|------|
| GD-01 | Group 实体化 | 新增独立 groups 表，group 从文本标签变为独立实体 |
| GD-02 | 自动创建 | 创建 upstream 时若 group 不存在，自动创建（api_key 为空） |
| GD-03 | 单 Key 策略 | 每个 group 只支持一个 api_key，暂不支持 key 轮换 |
| GD-04 | Master Key | ADMIN_TOKEN 是 master key，在任何 group 上都可通过 |
| GD-05 | 空 key 兜底 | group 未设 api_key 时，必须用 ADMIN_TOKEN 才能访问 |
| GD-06 | 删除不清理 | 最后一条 upstream 被删除后，group 记录保留 |
| GD-07 | 错误统一 | 不存在的 group / key 错误都返回 401，防止枚举 group 名 |
| GD-08 | 出站移除 | 转发时若 upstream 无 api_key，移除 Authorization header（不透传 group key） |
| GD-09 | Group 管理嵌入 | Group 管理嵌入现有管理 UI，不设独立页面 |
| GD-10 | 旧兼容 | 升级后自动创建 groups 记录，平滑过渡 |

---

## 十、后续待做

### Phase 分配建议

Group API Key 的设计可以融入现有路线图的 Phase 2（管理 API）中一起实现，因为：

- Group CRUD 本质上是管理 API 的扩展
- 认证逻辑的修改在路由分发层（server.ts / 路由中间件）
- 不需要单独一个 Phase

### 尚未决定的问题（留待实施时讨论）

- [ ] Group Key 的 hash 存储策略？与 ADMIN_PASSWORD 一致用 sha256，还是明文？（建议：不与 upstream.api_key 区别对待，保持简洁）
- [ ] 启动时公网模式下的空 key 校验细则（哪些条件组合下拒绝启动）
- [ ] UI 上 group 管理的具体交互细节（展开/折叠、布局位置）

---

## 十一、参考来源

- `docs/1-详细需求记录.md` — 原始需求文档（第 3.3 节认证架构、第 4 节设计决策）
- `docs/2-路线图.md` — 项目路线图
- `docs/LLM-Upstream-Proxy-Proposal.md` — 初始提案
