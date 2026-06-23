# Phase 3：管理 UI 设计与实施方案

> 目标：浏览器可打开 `/admin`，可视化查看和操作 upstream。
>
> 关键验证点："浏览器打开 /admin 看到管理面板，登录后可查看状态、增删改查"

---

## 修订记录

| 日期 | 版本 | 内容 |
|------|------|------|
| 2026-06-23 | v1 | 初始版本，基于讨论推演 + 原型设计 |
| 2026-06-23 | v2 | 修正：HTMX 端点职责澄清、密码/Token 存储策略修复、CSS 抽取共享、分组面板数据源补充、表单提交改用 Alpine.js、IP 绑定反向代理兼容 |
| 2026-06-23 | v3 | 修正：AD-06 路由策略改为"页面路由优先"不必检查 Accept 头；登录页 Alpine.js 职责修正为 fetch 拦截而非传统表单提交；renderUpstreamTable 示例更新为 Alpine.js 操作；dashboard"全部检查"补充数据源说明 |
| 2026-06-23 | v4 | 修正：登录成功响应从 302 改为 200 `{ ok: true }`，避免 fetch 跟随重定向导致 URL 不符问题 |
| 2026-06-23 | v5 | 修正：实施审查反馈——`/admin/upstreams` 表格操作列补"启用/禁用"按钮 + `toggleActive` Alpine.js 函数（3.3 节）；删除三个 HTML 页面中无实际注销功能的"退出"链接（11 节）；删除过时的 Content-Type CSRF 豁免段（4.4 节） |

---

## 1. 架构决策

### AD-01：页面架构 — 多页面

| 项目 | 值 |
|------|-----|
| 决策 | **多页面**：每个管理功能对应一个独立 HTML 页面，页面间通过 `<a>` 跳转 |
| 理由 | 页面职责清晰、URL 可直接定位到特定功能、HTMX 片段各管各的互不干扰 |
| 替代方案 | 单页 + HTMX fragment 架构 |
| 否决理由 | 多页面逻辑更简洁，每个页面 Alpine.js + HTMX 只管理自己那一块 |

### AD-02：数据获取 — HTMX 驱动（读） + Alpine.js fetch（写）

| 项目 | 值 |
|------|-----|
| 决策 | **读操作用 HTMX，写操作用 Alpine.js fetch**：读操作（表格、统计、分组 tab）由服务端 `/_/` 前缀的新端点渲染 HTML 片段，HTMX 加载并局部替换。写操作（创建/编辑表单、删除确认弹窗后执行删除）由 Alpine.js 调现有 JSON API，成功/失败由 JS 处理 |
| 理由 | 现有 API 返回 JSON 而非 HTML，读操作新增 `/_/` 端点返回 HTML 片段（调用同一批 DB 函数），写操作复用现有 JSON API 不走额外 HTML 渲染路径。`hx-trigger="every 5s"` 自动刷新只用于读场景 |
| 风险规避 | 写操作（删除/手动检查/切换启用）原来设计用 HTMX 但现有 API 只返回 JSON，HTMX 拿到 JSON 会显示为文本。改为 Alpine.js fetch 调 JSON API，完成后触发 HTMX 自动刷新表格 |

**HTMX 端点职责范围（仅读操作）：**
- `GET /admin/_/stats` → HTML 统计卡片
- `GET /admin/_/dashboard-body` → HTML 整个仪表板内容区
- `GET /admin/_/upstream-table` → HTML 表格行
- `GET /admin/_/group-tabs` → HTML 分组 tab 按钮

**写操作（Alpine.js fetch + HTMX 自动刷新）：**
- 删除：Alpine.js 调 `DELETE /admin/upstreams/:id` → 成功后 HTMX 每 5 秒自动刷新表格
- 手动检查：Alpine.js 调 `POST /admin/upstreams/:id/check` → 结果通过 Alpine 更新 UI（或等 HTMX 刷新）
- 启用/禁用：Alpine.js 调 `PATCH /admin/upstreams/:id` → 等 HTMX 刷新
- 表单提交：Alpine.js 调 `POST/PATCH /admin/upstreams` → 成功跳转，失败显示内联错误

### AD-03：认证方案 — Session Cookie 完整实现

| 项目 | 值 |
|------|-----|
| 决策 | 按需求文档 3.3 节完整实现：HMAC-SHA256 签名 cookie + IP 绑定 + 24h 过期 + 暴力破解防护 |
| 理由 | 公网部署必须可靠。密码登录是用户理解成本最低的方案 |
| 实现量 | ~80 行（含 session + 暴力防护 + 兼容处理） |

**密码/Token 存储策略（审查修正）：**

保留现有的明文 `ADMIN_TOKEN` 用于 Bearer 比较不变。新增两个变量：

| 变量 | 来源 | 用途 | 存储形式 |
|------|------|------|---------|
| `ADMIN_TOKEN` | `ADMIN_TOKEN` 环境变量，或 fallback 到 `ADMIN_PASSWORD` 明文 | Bearer Token 比较（`===` 明文，现有行为不变） | 明文 |
| `ADMIN_PASSWORD_HASH` | `SHA-256(ADMIN_PASSWORD)` | 登录页密码校验 | SHA-256 hash |
| `SESSION_SECRET` | `crypto.randomUUID()` | Session cookie HMAC 签名 key | 明文 |

**修正原因：** 原方案对 `ADMIN_PASSWORD` 做 hash 后存，但 Bearer token 比较需要明文。如果 `ADMIN_TOKEN` 未设置（等于 `ADMIN_PASSWORD` 值），hash 后的值无法通过 `===` 比较。修复后两者独立存储，互不干扰。

### AD-04：HTML 片段渲染位置

| 项目 | 值 |
|------|-----|
| 决策 | 新建 `src/admin-ui.ts`，包含所有页面渲染和 HTML 片段渲染逻辑 |
| 理由 | 与 `src/admin.ts`（JSON API）职责分离，admin.ts 不改动。render 函数用模板字符串拼接 |
| 实现量 | ~50 行渲染函数 |

### AD-05：依赖加载 — 本地 Vendor

| 项目 | 值 |
|------|-----|
| 决策 | 下载 Alpine.js + HTMX 到 `src/admin-ui/vendor/`，服务端通过 `/admin/static/` 路由提供 |
| 理由 | 部署在无外网环境的 AutoDL 内网机器时 UI 仍可用；`bun build --compile` 可打包进二进制 |
| 替代方案 | CDN 加载 — 依赖外网，与已知约束冲突 |

### AD-06：路由冲突处理 — 页面路由优先匹配

| 项目 | 值 |
|------|-----|
| 决策 | 页面路由（`/admin/`、`/admin/upstreams`、`/admin/upstreams/new`、`/admin/login`）优先匹配，**不检查 Accept 头**。HTMX 片段走 `/_/` 前缀不与页面路由冲突，JSON API 降级在最后 |
| 理由 | 浏览器地址栏访问 `/admin/upstreams` 时始终返回 HTML 页面，curl 仍可通过未匹配的路由获取 JSON。HTMX `hx-get` 不走页面路由，直接走 `/_/` 前缀 |
| 路由顺序 | `静态文件 → 登录 → 认证 → HTMX 片段 → 完整页面 → JSON API 降级` |

### AD-07：CSS 组织方式

| 项目 | 值 |
|------|-----|
| 决策 | **抽取共享 CSS 文件**：设计 token + 组件样式抽取到 `src/admin-ui/style.css`，所有页面通过 `<link href="/admin/static/style.css">` 引用 |
| 理由 | 原型 ~100 行 CSS 重复 4 个文件共计 ~400 行。共享后单文件维护，修改颜色/间距/组件只需改一处 |
| 代价 | 多一个 HTTP 请求（但浏览器缓存，实际上一次请求后就不再重复加载） |

### AD-08：表单提交方式

| 项目 | 值 |
|------|-----|
| 决策 | **Alpine.js fetch + JSON API**（非 HTMX hx-post） |
| 理由 | 现有 `POST/PATCH /admin/upstreams` 返回 JSON。HTMX 拿到 JSON 会直接显示为文本。Alpine.js 可处理 JSON 响应——成功跳转/失败显示内联错误 |
| 否决理由 | 让 `/_/` 端点多返回 HTML 版本——增加后端代码量，且 x-www-form-urlencoded 与现有 JSON API 的 Content-Type 要求冲突 |

### AD-09：Error 提示方式

| 项目 | 值 |
|------|-----|
| 决策 | **内联提示 + 模态确认**：表单错误显示在表单内顶部区域，删除操作使用确认弹窗 |
| 理由 | 最简单，不需要 toast 组件。3 个页面都没有独立 toast 组件需求 |
| 否决理由 | Toast 通知—页面少，不需要全局通知机制 |

---

## 2. 页面与路由规划

### 2.1 完整页面（含 `<html>` 骨架）

| 路由 | 文件 | 说明 |
|------|------|------|
| `GET /admin/login` | `src/admin-ui/login.html` | 登录页。无认证要求 |
| `GET /admin/` | `src/admin-ui/dashboard.html` | 总览看板。统计卡片 + 分组面板 + 上游卡片 |
| `GET /admin/upstreams` | `src/admin-ui/upstreams.html` | 上游管理。搜索 + 分组 tab + 表格 + 删除弹窗 |
| `GET /admin/upstreams/new` | `src/admin-ui/upstream-form.html` | 新建/编辑表单。`?id=` 参数区分模式 |

### 2.2 HTMX 片段（纯 HTML，无 `<html>` 骨架）

| 路由 | 用途 | 返回 | 供哪个页面使用 |
|------|------|------|--------------|
| `GET /admin/_/stats` | 刷新统计数字 | 4 个 stat-card | dashboard |
| `GET /admin/_/dashboard-body` | 刷新整个仪表板内容 | 统计行 + 分组面板 + 上游卡片 | dashboard |
| `GET /admin/_/upstream-table?group=` | 加载表格行 | `<tr>` 列表 | upstreams |
| `GET /admin/_/group-tabs` | 加载分组 tab 按钮列表 | `<button>` 列表 | upstreams |

**片段路由前缀约定：** 统一用 `/_/` 前缀，与页面路由和 JSON API 路径不冲突。所有 `/_/` 端点是新增的 HTML 渲染端点，不修改现有 JSON API。

**写操作不走 HTMX 片段：** 删除、手动检查、启用/禁用、表单创建/编辑由 Alpine.js 调用现有 JSON API，操作完成后依赖 HTMX 的自动刷新（`hx-trigger="every 5s"`）更新视图。

### 2.3 静态文件

| 路由 | 文件 |
|------|------|
| `GET /admin/static/alpine.min.js` | `src/admin-ui/vendor/alpine.min.js` |
| `GET /admin/static/htmx.min.js` | `src/admin-ui/vendor/htmx.min.js` |
| `GET /admin/static/style.css` | `src/admin-ui/style.css` |

**静态文件优化提示（审查修正）：** 部署在 Caddy/Nginx 反向代理后时，应将 `/admin/static/` 配置为代理直连文件系统（不经过 Bun），减少应用层负载。

### 2.4 认证端点

| 路由 | 说明 |
|------|------|
| `POST /admin/login` | 验证密码 → Set-Cookie → 200 `{ ok: true }`（Alpine.js 收到后跳转到 `/admin/`） |

---

## 3. 页面设计

### 3.1 登录页 (`login.html`)

**组件：**
- Logo + 标题
- 密码输入框
- 错误提示区域
- 登录按钮（含 loading 状态）

**Alpine.js 职责：**
- `loginPass`：密码字段绑定
- `loginError`：错误提示
- `loginLoading`：提交 loading（防止重复提交）
- `async doLogin()`：拦截表单提交，`fetch('/admin/login', { ... credentials: 'include' })` 发送 JSON body
  - 成功（200 + Set-Cookie header）→ `window.location.href = '/admin/'`
  - 失败（401）→ 解析 `response.json()` 的 `error.message` → 显示在 `loginError`
  - 网络错误 → 显示"网络错误，请重试"

**HTMX 职责：** 无

**为什么不用传统 form POST：** 传统表单提交会导致页面刷新，Alpine.js 的 `loginError` / `loginLoading` 状态在页面刷新后丢失。Alpine.js 拦截 + fetch 模式可以在不刷新页面的情况下显示错误，成功后由 JS 跳转。

**UI 规格：** 居中卡片布局，最大宽度 400px，暗色背景，绿色 accent 按钮。

### 3.2 总览看板 (`dashboard.html`)

**布局：**
```
┌──────────────────────────────────────────────┐
│  Sidebar  │  Topbar (标题 + 全部检查按钮)      │
│            ├──────────────────────────────────┤
│  UpStream  │  统计卡片 (总数/健康/异常/已禁用)   │
│  v1        │                                    │
│            │  分组面板 1 (default)              │
│  [总览]    │  ┌──────┐ ┌──────┐ ┌──────┐      │
│  [Upstreams│  │ 名称  │ │ 名称  │ │ 名称  │      │
│   ]        │  │ URL   │ │ URL   │ │ URL   │      │
│  [新增]    │  │权重 优 │ │权重 优│ │权重 优│      │
│            │  └──────┘ └──────┘ └──────┘      │
│  代理运行中│                                    │
│  3/5 在线  │  分组面板 2 (embedding)             │
└────────────┴──────────────────────────────────┘
```

**组件：**
- **侧边栏：** 品牌标识 + 导航（总览/Upstreams/新增）+ 底部状态摘要
- **顶部栏：** 当前页面标题 + "全部检查"按钮 + "退出"链接
- **统计卡片行：** 4 个 stat-card（总数、健康、异常、已禁用）
- **分组面板：** 按 group 分组展示，每组内上游卡片排列
- **上游卡片：** 名称、健康状态 badge、URL、权重、优先级、错误信息

**HTMX 职责：**
- 仪表板内容区（统计 + 分组面板 + 上游卡片）：`hx-get="/admin/_/dashboard-body" hx-trigger="every 5s" hx-target=".dashboard-main"`

**Alpine.js 职责：**
- "全部检查"按钮：遍历 `upstreams` 数组逐条调用 `POST /admin/upstreams/:id/check`，完成后 HTMX 自动刷新
- 无其他状态管理——页面全由 HTMX 驱动

**设计要点：**
- 从原型 `dashboard.html` 直接改造
- 原型中 localStorage 模拟的数据 → 替换为真实 API 调用
- 每 5 秒自动刷新统计卡片
- 分组按 `group` 字段自动聚合
- "全部检查"按钮需要 `upstreams` 数组，Alpine.js 不能凭空得到。在 `init()` 时调 `fetch('/admin/upstreams')` 获取，或在 Alpine.js `x-data` 中用 HTMX 的 `hx-vals` 传入。推荐 `init()` 中 fetch：`this.upstreams = await (await fetch('/admin/upstreams')).json()`

### 3.3 上游管理页 (`upstreams.html`)

**布局：**
```
┌──────────────────────────────────────────────┐
│  Sidebar  │  Topbar (Upstream 列表 + 全部检查) │
│            ├──────────────────────────────────┤
│            │  [搜索框______] [全部][default]    │
│            │  [embedding][vip]         [+新增] │
│            ├──────────────────────────────────┤
│            │  名称│分组│URL│状态│权重│优│检查│操作│
│            │  ─────────────────────────────── │
│            │  ...                             │
│            │  ...                             │
│            └──────────────────────────────────┘
```

**组件：**
- **搜索框：** 客户端过滤名称和 URL
- **分组 tab：** 从服务端获取分组列表，点击切换过滤
- **表格：** 名称、分组、URL、状态 badge、权重、优先级、最后检查时间、操作按钮
- **操作按钮：** 编辑（跳转表单）、删除（确认弹窗）、手动检查、启用/禁用
- **删除确认弹窗：** Alpine.js 模态

**HTMX 职责：**
- 表格行：`hx-get="/admin/_/upstream-table?group=xxx" hx-trigger="every 5s" hx-target="tbody"`
- 分组 tab 列表：`hx-get="/admin/_/group-tabs" hx-trigger="load, every 15s" hx-target=".group-tabs"`
- 分组 tab 点击切换：`hx-get="/admin/_/upstream-table?group=xxx" hx-target="tbody"` + 用 Alpine.js 管理 `selectedGroup` 状态传入 `?group=`

**Alpine.js 职责：**
- `searchQuery`：搜索字段，客户端过滤（HTMX 加载全部数据后的二次过滤）
- `selectedGroup`：当前选中的分组，控制 HTMX 请求参数
- `deleteTarget` + `confirmDelete()` + `doDelete()`：删除确认弹窗
  - `doDelete()` 调用 `DELETE /admin/upstreams/:id`（JSON API）
  - 成功后 HTMX 每 5 秒自动刷新表格
- `checkSingle(u)`：调用 `POST /admin/upstreams/:id/check`（JSON API）
  - 完成后 HTMX 自动刷新
- `toggleActive(u)`：调用 `PATCH /admin/upstreams/:id { is_active: 0/1 }`（JSON API）
  - 完成后 HTMX 自动刷新

**设计要点：**
- 新建按钮跳转到 `/admin/upstreams/new`
- 编辑按钮跳转到 `/admin/upstreams/new?id=xxx`
- 搜索是客户端行为（HTMX 已加载全部数据，Alpine 客户端过滤不触发网络请求）

### 3.4 表单页 (`upstream-form.html`)

**布局：**
```
┌──────────────────────────────────────────────┐
│  Sidebar  │  Topbar (新增/编辑 + 返回列表)     │
│            ├──────────────────────────────────┤
│            │  名称 [________________]          │
│            │  URL  [________________]          │
│            │  API Key [________________]       │
│            │  权重 [___]  优先级 [___]          │
│            │  分组 [___]  检查路径 [___]        │
│            │                                    │
│            │  启用 [==================] toggle  │
│            │                                    │
│            │      [取消]    [创建/保存修改]     │
│            └──────────────────────────────────┘
```

**组件：**
- 名称输入（必填）
- URL 输入（必填）
- API Key 输入（password 类型，可选）
- 权重输入（number，默认 1，最小 1）
- 优先级输入（number，默认 0）
- 分组输入（默认 `default`）
- 健康检查路径输入（默认 `/v1/models`）
- 启用/禁用 toggle
- 取消按钮（返回列表）
- 创建/保存按钮

**HTMX 职责：** 无 — 表单由 Alpine.js 驱动

**Alpine.js 职责：**
- `editId`：从 `?id=` URL 参数获取，判断新建/编辑模式
- `form` 对象：所有表单字段绑定（name、base_url、api_key、weight、priority、group、health_check_path、is_active）
- `formError`：提交错误信息（内联显示在表单顶部）
- `formLoading`：提交中状态
- `async saveUpstream()`：提交前基本校验 → `fetch()` 调 JSON API（`POST /admin/upstreams` 或 `PATCH /admin/upstreams/:id`）
  - 成功（201/200）→ `window.location.href = '/admin/upstreams'`
  - 失败（4xx）→ 解析 `response.json()` 中的 `error.message` 显示在 `formError`
- `init()`：编辑模式时 `fetch('/admin/upstreams/:id')` 加载现有数据预填表单

**设计要点：**
- 新建和编辑共用同一页面，`?id=` 参数区分
- 编辑时 Alpine.js 通过 `fetch` 获取现有数据（或 HTMX 加载预填表单片段）
- 提交后直接跳转到 `/admin/upstreams` 列表页

---

## 4. 认证实现

### 4.1 启动流程（修改 `index.ts`）

```
启动时：
  1. 读取 ADMIN_PASSWORD
     ├── 未设置 → process.exit(1)（已有逻辑，保持不变）
     └── 已设置 → 同时保存两个值：
          ├── ADMIN_TOKEN  ← 明文（用于 Bearer 比较，现有行为不变）
          └── ADMIN_PASSWORD_HASH ← SHA-256(password)（用于登录页密码校验）
  2. 读取 ADMIN_TOKEN（可选，环境变量）
     ├── 已设置 → 覆盖步骤 1 中的 ADMIN_TOKEN（Hash 不受影响）
     └── 未设置 → 使用 ADMIN_PASSWORD 明文（步骤 1 已存）
  3. 生成 SESSION_SECRET = crypto.randomUUID()
```

### 4.2 Session Cookie 生成

```
function signSession(ip: string): string {
  const expiry = Date.now() + 86400_000; // 24h
  const payload = `${ip}|${expiry}`;
  const sig = HMAC_SHA256(SESSION_SECRET, payload);
  return base64(payload) + '.' + base64(sig);
}
```

### 4.3 Cookie 校验

```
function verifySession(cookie: string, ip: string): boolean {
  const [payloadB64, sigB64] = cookie.split('.');
  const payload = base64_decode(payloadB64);
  const [storedIp, expiryStr] = payload.split('|');
  
  // 校验过期
  if (Date.now() > parseInt(expiryStr)) return false;
  // 校验 IP 绑定（反向代理时使用 X-Forwarded-For）
  if (storedIp !== ip) return false;
  // 校验签名——恒定时间比较防止时序攻击
  const expectedSig = HMAC_SHA256(SESSION_SECRET, payload);
  const decodedSig = base64_decode(sigB64);
  return crypto.timingSafeEqual(expectedSig, decodedSig);
}
```

**IP 提取逻辑（审查修正）：**
```
function getClientIp(req: Request): string {
  // 反向代理场景
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0]!.trim();
  // Cloudflare
  const cf = req.headers.get('cf-connecting-ip');
  if (cf) return cf;
  // 直连
  return req.headers.get('x-real-ip') || '127.0.0.1';
}
```

**恒定时间比较（审查修正）：** 使用 Bun 内置的 `crypto.timingSafeEqual()`（来自 Node.js `crypto` 模块），避免 JavaScript `===` 字符串比较的短路特性导致时序泄露。

### 4.4 认证中间件修改（`src/auth.ts`）

`requireAdminAuth()` 从只检查 Bearer token 变为并列检查。新增 `requireAdminPage()` 用于页面路由（先尝试验证，失败则 302 跳转）：

```
// 专用于页面路由：未认证时 302 跳转登录页，不返回 401 JSON
function requireAdminPage(req): Response | null {
  // 通道 A：API Token（兼容：HTMX 片段请求也可能带 Bearer）
  const token = extractBearer(req);
  if (token && token === ADMIN_TOKEN) return null;

  // 通道 B：Session Cookie
  const cookie = parseCookie(req.headers.get('cookie')).admin_session;
  if (cookie && verifySession(cookie, getClientIp(req))) return null;

  // 未认证 → 302 跳转登录（不管是浏览器还是 HTMX 片段请求）
  return new Response(null, { status: 302, headers: { Location: '/admin/login' }});
}

// 原有 requireAdminAuth 不动（JSON API 认证）
// 仍返回 401 JSON（脚本/curl 使用者看到 JSON 错误）
```

### 4.5 登录动作

```
POST /admin/login
  1. 检查 IP 锁定状态 + await sleep(1000)
  2. sha256(body.password) === storedHash?
     ├── 是 → Set-Cookie: admin_session=xxx; HttpOnly; SameSite=Lax; Path=/admin; Max-Age=86400
     │        → 200 { ok: true }
     └── 否 → 失败计数 +1，返回 401 { error: { message: "密码错误" } }
```

**为什么返回 200 而不是 302：** Alpine.js 使用 `fetch()` 调用登录接口，如果服务端返回 302，fetch 会自动跟随跳转到 `/admin/` 但 URL 仍停在 `/admin/login`。改为返回 200 后，Alpine.js 收到响应执行 `window.location.href = '/admin/'`，浏览器正常加载管理面板。

### 4.6 暴力破解防护

同需求文档 3.3.6 节：
- `await sleep(1000)` 统一延迟
- 同 IP 3 次失败 → lock 30s
- 锁定周期指数递增（30s → 60s → 120s）

存储在内存 `Map<string, FailState>` 中。

---

## 5. 服务端渲染逻辑（`src/admin-ui.ts`）

### 5.1 模块结构

```typescript
// src/admin-ui.ts

// ── 页面渲染 ──
// 读取 HTML 文件（启动时缓存到内存），返回完整的 Response
function servePage(name: string): Promise<Response>
// 读取静态文件（启动时缓存到内存）
function serveFile(name: string): Response

// ── HTMX 片段渲染（调用 db.ts/health.ts 查询数据，返回 HTML）──
// 渲染仪表板内容区（统计 + 分组面板 + 上游卡片 + 事件列表）
function renderDashboardBody(): string
// 渲染统计卡片行（4 个 stat-card）
function renderStats(): string
// 渲染 upstream 表格行
function renderUpstreamTable(group?: string): string
// 渲染分组 tab 按钮列表
function renderGroupTabs(): string

// ── 认证 ──
// session 签名/校验
function signSession(ip: string): string
function verifySession(cookie: string, ip: string): boolean
// 登录处理
function handleLogin(req: Request): Promise<Response>

// ── 工具 ──
function escapeHtml(str: string): string
function getClientIp(req: Request): string
```

### 5.2 渲染函数示例

```typescript
function renderUpstreamTable(group?: string): string {
  const upstreams = listUpstreams(group);
  if (upstreams.length === 0) {
    return '<tr><td colspan="8" style="...">没有匹配的 upstream</td></tr>';
  }
  return upstreams.map(u => {
    const statusClass = u.healthy ? 'online' : u.is_active ? 'offline' : 'degraded';
    const statusText = u.healthy ? '健康' : !u.is_active ? '禁用' : '异常';
    return `<tr>
      <td><strong>${escapeHtml(u.name)}</strong></td>
      <td><span class="mono">${escapeHtml(u.group)}</span></td>
      <td><span class="mono">${escapeHtml(u.base_url)}</span></td>
      <td><span class="status-badge ${statusClass}">${statusText}</span></td>
      <td class="mono">${u.weight}</td>
      <td class="mono">${u.priority}</td>
      <td class="mono">${u.last_health_check || '—'}</td>
      <td>
        <div class="actions">
          <a href="/admin/upstreams/new?id=${u.id}" ...>编辑</a>
          <button @click="confirmDelete('${u.id}', '${escapeHtml(u.name)}')" data-delete-target>删除</button>
          <button @click="checkSingle('${u.id}')">检查</button>
          <button @click="toggleActive('${u.id}', ${u.is_active ? 0 : 1})">${u.is_active ? '禁用' : '启用'}</button>
        </div>
      </td>
    </tr>`;
  }).join('\n');
}
```

渲染函数合计约 50 行，纯字符串拼接，无模板引擎。

---

## 6. 路由集成（`index.ts` 修改）

### 6.1 新增路由

```typescript
// 在 handleRequest 中 /admin/ 路由分支内扩展：

// ── 静态文件（无需认证）──
if (url.pathname.startsWith('/admin/static/')) {
  const fileName = url.pathname.replace('/admin/static/', '');
  return serveFile(fileName);
}

// ── 登录（无需认证）──
if (url.pathname === '/admin/login') {
  if (method === 'GET') return servePage('login.html');
  if (method === 'POST') return handleLogin(req);
}

// ── 其他页面/片段需要认证 ──
const authErr = requireAdminPage(req);
if (authErr) return authErr;

// ── HTMX 片段路由 ──
if (url.pathname.startsWith('/admin/_/')) {
  return handleFragmentRequest(req, url);
}

// ── 完整页面路由 ──
if (url.pathname === '/admin/' || url.pathname === '/admin') {
  return servePage('dashboard.html');
}
if (url.pathname === '/admin/upstreams') {
  return servePage('upstreams.html');
}
if (url.pathname === '/admin/upstreams/new') {
  return servePage('upstream-form.html');
}

// ── JSON API 降级（原有逻辑）──
// GET /admin/upstreams 等 JSON API 端点由 handleAdminRequest 处理
// 页面路由已优先匹配，不会走到这一步
return handleAdminRequest(req, url);
```

### 6.2 页面与 API 共存策略

`GET /admin/upstreams` 路由现在有两个消费者：
- 浏览器 → 期望 HTML 页面
- curl/HTMX → 期望 JSON 或 HTML 片段

**判断逻辑：**
```
1. 先匹配完整页面路由（/admin/、/admin/upstreams、/admin/upstreams/new、/admin/login）
2. 匹配 → 返回 HTML 页面（不管 Accept 头，因为页面路由是明确的）
3. 不匹配 → 走 HTMX 片段路由（/_/ 前缀）
4. 再不匹配 → 走 JSON API（原有逻辑，不动）
```

对于 `GET /admin/upstreams` 这个严格冲突的情况：

方向确定：**用户在浏览器地址栏通过 `<a>` 导航到 `/admin/upstreams`，始终返回 HTML 页面**。`hx-get` 请求走 `/_/upstream-table` 前缀，不走 `/admin/upstreams`。

---

## 7. 会话管理

### 7.1 无状态 Session

| 项目 | 决定 |
|------|------|
| 存储 | 不存 DB，不存文件。全部信息编码在 cookie 中 |
| 签名 | HMAC-SHA256，key = 启动时随机生成的 SESSION_SECRET |
| 内容 | `base64(ip + "|" + expiry)` + `.` + `base64(HMAC)` |
| 过期 | 24 小时 |
| IP 绑定 | cookie 内记录签发时的客户端 IP，每次请求校验 |

### 7.2 退出登录

不实现显式登出按钮——`Max-Age=86400` 自动过期。重启服务后所有 session 自动失效（SESSION_SECRET 重新生成）。

---

## 8. 文件清单与行数预估

### 8.1 新增文件

| 文件 | 预估行数 | 说明 |
|------|---------|------|
| `src/admin-ui.ts` | ~180 | 页面渲染(20) + 片段渲染(60) + session 校验(40) + 登录处理(30) + 工具(10) + 文件缓存(10) + 片段路由派发(10) |
| `src/admin-ui/style.css` | ~100 | 从原型抽取的设计 token + 组件样式（原 400 行重复缩减为 1 份） |
| `src/admin-ui/dashboard.html` | ~250 | 从原型改造（去除内联 CSS 和 mock 数据），保留 Alpine 框架和 HTMX 属性 |
| `src/admin-ui/upstreams.html` | ~250 | 从原型改造，同上 |
| `src/admin-ui/upstream-form.html` | ~200 | 从原型改造，表单提交改为 Alpine.js fetch |
| `src/admin-ui/login.html` | ~80 | 从原型改造，POST 到真实后端 |
| `src/admin-ui/vendor/alpine.min.js` | — | 下载 |
| `src/admin-ui/vendor/htmx.min.js` | — | 下载 |

### 8.2 修改文件

| 文件 | 预计改动量 | 改动内容 |
|------|-----------|---------|
| `src/auth.ts` | +~40 行 | 追加 cookie 校验、IP 提取、session 签名/校验 |
| `index.ts` | +~40 行 | 追加页面路由、静态文件路由、fragment 路由 |

### 8.3 不修改的文件

| 文件 | 理由 |
|------|------|
| `src/types.ts` | 类型定义不需要改 |
| `src/db.ts` | 不需要新的数据库操作 |
| `src/balancer.ts` | 负载均衡逻辑不变 |
| `src/proxy.ts` | 代理逻辑不变 |
| `src/health.ts` | 健康检查逻辑不变 |
| `src/admin.ts` | JSON API 逻辑不变。仅 `index.ts` 路由层调整路由优先级（页面路由优先，降级到 JSON API），admin.ts 代码本身不修改 |

---

## 9. 验证标准

### 9.1 登录流程

```
1. 浏览器打开 http://localhost:8000/admin/
   → 302 跳转到 /admin/login（未认证）
2. 输入错误密码
   → 显示错误提示，1 秒后清除
3. 输入正确密码
   → 设置 cookie，跳转到管理面板
4. 关闭浏览器重新打开 /admin/
   → cookie 有效，直接显示面板（24h 内）
```

### 9.2 Dashboard

```
1. 登录后看到统计卡片：总数、健康、异常、已禁用
2. 看到分组面板，分组名正确
3. 每个分组下上游卡片正确显示名称、URL、状态、权重、优先级
4. 异常上游显示 last_error 信息
5. 等待 5 秒 → 统计数字自动刷新
```

### 9.3 Upstream 表格

```
1. 看到完整表格（名称、分组、URL、状态、权重、优先级、最后检查、操作）
2. 分组 tab 可点击过滤
3. 搜索框可过滤名称和 URL
4. 点击"新增" → 跳转到表单页
5. 点击"编辑" → 跳转到表单页，数据预填
6. 点击"删除" → 弹确认框 → 确认 → 行消失
7. 点击"检查" → 状态刷新
8. 点击"启用/禁用" → 切换 is_active → 5 秒内自动刷新反映新状态
```

### 9.4 表单

```
1. 新建模式：空表单，标题为"新增 Upstream"
2. 编辑模式：数据预填，标题为"编辑 Upstream"
3. 必填字段（名称、URL）为空时提示
4. 提交成功 → 跳转到列表页
5. 提交失败 → 错误提示
```

---

## 10. 实施步骤

### Step 1：下载 Vendor 文件

```
- 下载 alpine.min.js 和 htmx.min.js 到 src/admin-ui/vendor/
- 原型中引用 CDN 的 <script> 标签改为 /admin/static/... 路径
```

### Step 2：抽取共享 CSS

```
- 从原型 dashboard.html 提取 :root 设计 token + 全部组件样式
- 写入 src/admin-ui/style.css
- 4 个 HTML 文件的 <style> 替换为 <link href="/admin/static/style.css">
- 每个文件保留页特有的极少量样式（如有）
```

### Step 3：认证基础设施

```
文件：src/admin-ui.ts（session 部分）、src/auth.ts（修改）
- 实现 signSession / verifySession（HMAC-SHA256 + crypto.timingSafeEqual）
- 实现 getClientIp（X-Forwarded-For → cf-connecting-ip → 直连 IP）
- 实现 requireAdminPage（cookie + Bearer 并列检查，失败 302 跳转登录）
- 实现 handleLogin（密码校验 + sleep + 暴力破解防护 + Set-Cookie + 200 { ok: true }）
- 保留原有 requireAdminAuth 不变
- 记录修订：更新 AD-03 提及的变量存储策略
```

### Step 4：服务端渲染

```
文件：src/admin-ui.ts（渲染部分）
- 实现 servePage（启动时 Bun.file() 读入内存 Map 缓存）
- 实现 serveFile（静态文件缓存到内存）
- 实现 renderDashboardBody（stats + group panels + upstream cards）
- 实现 renderUpstreamTable（表格行 + 操作按钮）
- 实现 renderGroupTabs（分组 tab 按钮列表）
- 实现 escapeHtml / getClientIp 工具函数
```

### Step 5：路由集成

```
文件：index.ts
- 在 /admin/ 路由分支中：
  1. 先匹配静态文件路由（无需认证）
  2. 再匹配登录路由（无需认证）
  3. requireAdminPage 认证
  4. HTMX 片段路由
  5. 完整页面路由
  6. JSON API 降级
- CSRF Content-Type 检查豁免 /admin/login
```

### Step 6：页面文件

```
文件：src/admin-ui/login.html
- 保留原型 UI 设计
- 替换 Alpine.js mock 为 Alpine.js fetch 拦截 + JSON API 调用
- 成功 → `window.location.href = '/admin/'`，失败 → 内联错误提示

文件：src/admin-ui/dashboard.html
- 替换原型 localStorage 为 HTMX hx-get="/admin/_/dashboard-body"
- 添加 hx-trigger="every 5s" 自动刷新
- "全部检查"按钮用 Alpine.js 循环调 API
- CSS 引用改为 style.css

文件：src/admin-ui/upstreams.html
- 替换原型 localStorage 为 HTMX hx-get 加载表格行 + 分组 tab
- Alpine.js 管理：搜索过滤、selectedGroup、删除确认弹窗
- 写操作（删除/检查/切换）用 Alpine.js fetch 调 JSON API
- 添加 hx-trigger="every 5s" 自动刷新表格
- CSS 引用改为 style.css

文件：src/admin-ui/upstream-form.html
- 替换原型 localStorage 为 Alpine.js fetch 调 JSON API
- 编辑模式 init() 时 fetch GET /admin/upstreams/:id 预填
- Alpine.js 管理：表单字段绑定、校验、formError、formLoading
- 成功 → window.location.href = '/admin/upstreams'
- 失败 → 内联显示 JSON API 返回的错误信息
- CSS 引用改为 style.css
```

### Step 7：TypeScript 检查 + 冒烟测试

```
- bun x tsc --noEmit 无错误
- 手动验证全部 4 个页面的功能
- 验证 curl 调用 JSON API 仍然正常（未破坏现有 API）
```

---

## 11. 不包含的内容（边界）

| 功能 | 说明 |
|------|------|
| 模型聚合面板 | Phase 4 |
| 请求日志 | v2 |
| Prometheus 指标暴露 | v2 |
| 批量操作（批量删除/启用/禁用） | 超出 Phase 3 范围 |
| 响应式手机端适配 | Phase 3 仅桌面端 |
| 明/暗主题切换 | 仅暗色主题 |
| Toast 通知 | 只用内联提示 + 删除确认弹窗 |
| 显式退出登录 | Session 24h 过期 + 重启失效 |

---

## 12. 风险清单

| 风险 | 影响 | 缓解措施 |
|------|------|---------|
| `GET /admin/upstreams` 路由冲突（HTML 页面 vs JSON API） | 影响外部脚本兼容性 | 页面路由优先匹配，HTMX 片段走 `/_/` 前缀，JSON API 降级在最后。现有 curl 用户不受影响 |
| HTTPS 明文传输密码 | 密码泄露 | 部署文档强调 HTTPS 必要性，项目自身只提供 HTTP |
| cookie 未设置 Secure 标志 | 非 HTTPS 下 cookie 可能被窃 | SameSite=Lax + HttpOnly 已提供基础保护，Secure 无法在纯 HTTP 下设置 |
| IP 绑定时反向代理拿不到真实 IP | Session 校验失败，无法登录 | `getClientIp()` 优先尝试 `X-Forwarded-For` 头解决 |
| 恒定时间比较在 JS 中误用 `===` | 时序攻击可逐字节猜解 session | 强约束：必须使用 `crypto.timingSafeEqual()` |
| 表单提交后 HTMX 自动刷新展示旧数据 | 用户看到已删除的行短暂出现 | 短暂延迟（~5s）在最终一致性范围内可接受。高频操作时用户可手动触发"全部检查"立即刷新 |

---

## 13. 设计图参考

管理 UI 的视觉设计原型位于：
```
/Users/midnite/Projects/OpenDesignProjects/upstream-cluster/
├── login.html        ← 登录页视觉设计
├── dashboard.html    ← 总览看板视觉设计
├── upstreams.html    ← 上游管理页视觉设计
└── upstream-form.html ← 表单页视觉设计
```

四个原型为完整 Figma 导出的 HTML 文件，包含：
- 完整的 CSS 设计系统（颜色、间距、圆角、阴影、字体）
- 所有组件的 Alpine.js 交互逻辑（仅数据源为 localStorage mock，需替换为真实 API）
- SVG 图标和状态指示器

本阶段实现时：**保留原型的 CSS 和组件结构，将数据源从 localStorage 替换为 HTMX 加载的服务端 HTML 片段**。
