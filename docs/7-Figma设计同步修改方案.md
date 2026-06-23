# 7 - Figma 设计同步修改方案

> 分析 OpenDesignProjects 中的 Figma 原型与当前代码实现之间的差异，制定同步修改计划。

---

## 1. 背景

项目 `upstream-cluster` 的管理 UI 已基于 Phase 3 方案实现（详见 `6-Phase-3-管理UI设计与实施方案.md`），包含 4 个 HTML 页面 + 1 个共享 CSS 文件 + 完整后端。

`/Users/midnite/Projects/OpenDesignProjects/upstream-cluster/` 中的 HTML 原型在设计工具中进行了更新，需要与当前代码比对，找出差异并同步。

## 2. 调研发现

### 2.1 两份代码的定位差异

| 维度 | Figma 原型 (OpenDesignProjects) | 当前代码 (src/admin-ui/) |
|------|-------------------------------|------------------------|
| 目的 | **视觉设计稿**、布局/色彩/交互原型 | **生产代码**，带真实后端、API 鉴权、服务端渲染 |
| 数据源 | `localStorage` 内置模拟数据 | `bun:sqlite` 真实数据库 + 管理 API |
| 样式 | 每个页面内嵌 `<style>`，重复 CSS | 共享 `style.css`，HTML 引用 `<link>` |
| 功能 | 仅 UI 展示，无真实操作 | 登录鉴权、HTMX 自动刷新、CRUD、状态同步 |
| 交互 | 模拟点击/跳转 | 真实 API 调用 + 错误处理 + 加载状态 |

### 2.2 关键发现：设计意图 vs 已有决策冲突

**"退出"按钮 — 设计意图与 Phase 3 决策矛盾：**

Figma 原型三个页面（dashboard、upstreams、upstream-form）的 topbar 中均有"退出"链接，指向 `login.html`。

但 Phase 3 v5（`6-Phase-3-管理UI设计与实施方案.md` 修订记录 v5）**明确决定移除"退出"链接**：

> "删除三个 HTML 页面中无实际注销功能的'退出'链接"

当前代码（src/admin-ui/ 中的 4 个 HTML）均无"退出"按钮，也无 `admin/logout` 端点。

**决策回溯：** 退出功能需要实现 session 清理（服务端 + cookie 清除），在当前阶段属于低优先级。用户可直接关闭浏览器标签页或等待 session 24h 自动过期。

### 2.3 不冲突的差异项（纯视觉微调）

以下差异存在于 Figma 原型与当前 `style.css` 之间，不涉及功能逻辑，仅影响视觉效果：

| 项目 | Figma 原型 | 当前代码 | 说明 |
|------|-----------|---------|------|
| `--radius-md` | `4px` | ~~`8px`~~ → `4px` ✅ | 卡片/表格圆角，已对齐 |
| `--radius-lg` | `8px` | ~~`16px`~~ → `8px` ✅ | 面板/模态框圆角，已对齐 |
| `.btn-login` 圆角 | `var(--radius-md)` = 4px | ~~`var(--radius-pill)`~~ → `var(--radius-md)` ✅ | 登录按钮方形 vs 药丸形，已修改 |
| `.btn-primary` 圆角 | `var(--radius-md)` | ~~`var(--radius-pill)`~~ → `var(--radius-md)` ✅ | "新增"按钮，已修改 |
| `.btn-save` 圆角 | `var(--radius-md)` | ~~`var(--radius-pill)`~~ → `var(--radius-md)` ✅ | 保存按钮，已修改 |
| `.group-tab` 圆角 | `var(--radius-md)` | ~~`999px`~~ → `var(--radius-md)` ✅ | 分组标签，已修改 |
| `.stat-card` 圆角 | `var(--radius-md)` = 4px | ~~`var(--radius-lg)`~~ → `var(--radius-md)` ✅ | 统计卡片，已修改 |

**注：** 所有差异已修复完毕。`--radius-md` / `--radius-lg` 的 token 值从 8px/16px 调整为 4px/8px，全局对齐 Figma 设计风格（偏方角）。

## 3. 差异项完整清单

### 3.1 需要修改的差异（建议执行）

| # | 所在页面 | 差异描述 | 类型 | 优先级 |
|---|---------|---------|------|--------|
| G-01 | 全部 HTML | Figma 页面使用内联 `<style>` + CDN Alpine.js；当前代码使用共享 `style.css` + vendor JS | 无需修改，当前方式是正确的 | — |
| G-02 | Dashboard | Figma 有"最近事件"(events-list) 面板，当前 dashboard 未渲染 | 功能缺失 | P2 |
| G-03 | Dashboard | Figma topbar 有"刷新"按钮，当前 topbar 为"全部检查" | 文字差异 | P3 |
| G-04 | Dashboard | Figma 模拟 25 条数据，当前为真实数据库 | 无需修改 | — |
| G-05 | Upstreams | Figma 操作列有"编辑/删除/检查"三个按钮，当前额外有"启用/禁用"按钮 | 当前更完整，无需修改 | — |
| G-06 | Upstreams | Figma table 最后一列为"操作"，额外有一列"错误信息"在状态列附近 | 当前在卡片中展示错误，表格无此列 | P3 |
| G-07 | Dashboard | `.stat-card` Figma 用 `var(--radius-md)` (4px)，当前用 `var(--radius-lg)` (16px) | token 与 Figma 设计不一致，需改 | P2 |

### 3.2 需要决策的差异（需确认）

| # | 差异描述 | 建议 | 理由 |
|---|---------|------|------|
| D-01 | **"退出"按钮**：Figma 三个页面都有，当前已删除 | **维持当前（不加退出）** | Phase 3 已有决策，logout 需要额外端点，低优先级 |
| D-02 | **圆角风格**：Figma 偏方（radius-md=4px），当前偏圆（radius-md=8px, pill） | **对齐 Figma（偏方）** | token 值及按钮样式均已修改为 Figma 设计值 |
| D-03 | **"最近事件"面板**：Figma dashboard 有，当前无 | **暂时不加** | 需要后端事件存储/查询能力，v2 范畴 |

## 4. 推荐修改方案

### 4.1 视觉对齐

所有修改均在 `style.css` 中完成，分为两层：

**层 1 — 全局 token 值对齐 Figma：**

| Token | 原值 | Figma 值 | 修改 |
|-------|------|---------|------|
| `--radius-md` | 8px | 4px | → `4px` |
| `--radius-lg` | 16px | 8px | → `8px` |

**层 2 — 元素级 token 用法对齐 Figma：**

| 元素 | 原 token | Figma 期望 | 修改 |
|------|---------|-----------|------|
| `.btn-login` | `--radius-pill` (9999px) | `--radius-md` (4px) | → `--radius-md` |
| `.btn-primary` | `--radius-pill` (9999px) | `--radius-md` (4px) | → `--radius-md` |
| `.btn-save` | `--radius-pill` (9999px) | `--radius-md` (4px) | → `--radius-md` |
| `.group-tab` | `999px` | `--radius-md` (4px) | → `--radius-md` |
| `.stat-card` | `--radius-lg` (16px) | `--radius-md` (4px) | → `--radius-md` |

### 4.2 仪表板"刷新"按钮文字对齐

Dashboard.html 中 topbar 按钮文字：

| 当前 | Figma |
|------|-------|
| "全部检查" | "刷新" |

**建议修改为"刷新"** —— 视觉原型已更新，且 dashboard 场景下"刷新"比"全部检查"更准确（用户刷新状态查看，而非主动发起健康检查）。

Upstreams 列表页保留"全部检查"（该页面按钮的确触发批量健康检查）。

### 4.3 "最近事件"面板

**暂不实现。** 理由：
- 需要后端 `events` 表或日志存储
- 当前 Phase 3 未包含此功能
- CSS 中 `.events-list` 相关样式已存在（标记为 unused）

将来实现时只需在 `renderDashboardBody()` 中加入事件列表片段即可。

### 4.4 "退出"按钮

**不恢复。** 理由：
- Phase 3 v5 已做明确决策，有会议记录
- 当前无 `/admin/logout` 端点
- Session 24h 自动过期 + 关闭标签页已是合理的安全实践

如果需要未来加回来，需要：
1. 新增 `POST /admin/logout` 端点（清除 session cookie）
2. 在三个页面 topbar 增加"退出"链接
3. 更新 `handleAdminRoute` 中的路由

### 4.5 Table 错误信息列

**暂不加。** 当前操作列的"检查"按钮即可查看最新状态。Figma 设计中的错误信息已在卡片和状态中展示。

---

## 5. 实施计划

### 步骤 1：修改 style.css — 圆角对齐

> 文件：`/Users/midnite/Projects/Web/upstream-cluster/src/admin-ui/style.css`

**全局 token 值修改：**

| Token | 行号 | 原值 | 改为 |
|-------|-----|------|------|
| `--radius-md` | ~28 | `8px` | `4px` |
| `--radius-lg` | ~29 | `16px` | `8px` |

**元素级 token 修改（按钮/标签从 pill 改为 md）：**

| CSS 选择器 | 行号（参考） | 修改 |
|-----------|------------|------|
| `.login-card .btn-login` | ~245 | `var(--radius-pill)` → `var(--radius-md)` |
| `.btn-primary` | ~422 | `var(--radius-pill)` → `var(--radius-md)` |
| `.btn-save` | ~559 | `var(--radius-pill)` → `var(--radius-md)` |
| `.group-tab` | ~401 | `999px` → `var(--radius-md)` |
| `.stat-card` | ~279 | `var(--radius-lg)` → `var(--radius-md)` |

> 全局 token 值变更影响所有使用 `--radius-md` / `--radius-lg` 的元素（按钮、输入框、卡片、面板、模态框等），一次性对齐 Figma 设计风格。

### 步骤 2：修改 dashboard.html — 按钮文字

> 文件：`/Users/midnite/Projects/Web/upstream-cluster/src/admin-ui/dashboard.html`

第 47 行：`全部检查` → `刷新`

### 步骤 3：修改 login.html — 按钮圆角

> 文件：`/Users/midnite/Projects/Web/upstream-cluster/src/admin-ui/login.html`

无样式修改（login 按钮样式来自 style.css 的 `.login-card .btn-login`），只需确保 style.css 修改生效。

### 步骤 4：验证

```
bun run index.ts
open http://localhost:8000/admin/login
```

- 登录页按钮为小圆角矩形（4px，非药丸）
- "新增"按钮为小圆角矩形（4px，非药丸）
- 保存按钮为小圆角矩形（4px，非药丸）
- 分组标签为小圆角矩形（4px，非药丸）
- 统计卡片圆角变小（4px，与大面板 8px 区分）
- upsteram 卡片、表单卡片、表格容器圆角均为 Figma 设计值
- Dashboard 刷新按钮文字为"刷新"（非"全部检查"）

### 步骤 5：回滚方案

如果视觉调整后用户不满意，只需在 style.css 中恢复对应 `border-radius` 值即可，单文件变更，无功能影响。

---

## 6. 附录：设计文件映射

| Figma 文件 | 对应当前代码 | 变动程度 |
|-----------|------------|---------|
| `login.html` (inline) | `src/admin-ui/login.html` | 结构一致，样式抽取到 CSS |
| `dashboard.html` (inline) | `src/admin-ui/dashboard.html` | 布局一致，功能差异见 3.1 |
| `upstreams.html` (inline) | `src/admin-ui/upstreams.html` | 布局一致，操作列更完整 |
| `upstream-form.html` (inline) | `src/admin-ui/upstream-form.html` | 布局一致，加了 loading/error 状态 |
| — | `src/admin-ui/style.css` | 共享样式，Figma 原型无对应文件 |
| — | `src/admin-ui.ts` (服务端渲染) | Figma 原型无对应（纯前端模拟） |
