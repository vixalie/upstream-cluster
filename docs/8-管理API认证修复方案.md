# 管理 API 认证修复方案

> 修复浏览器 admin UI 中所有写操作（新增/编辑/删除 upstream、健康检查等）因缺少 Bearer token 而返回 401 Unauthorized 的问题。

---

## 修订记录

| 日期 | 版本 | 内容 |
|------|------|------|
| 2026-06-24 | v1 | 基于 Proposal 调研产出实施方案 |

---

## 一、问题描述

admin 面板有**两层独立认证**，校验不同的凭据：

| 层级 | 位置 | 函数 | 接受凭据 | 校验失败行为 |
|------|------|------|----------|-------------|
| 页面层 | `index.ts:113` | `requireAdminPage` | Bearer token **或** session cookie | 302 跳转 `/admin/login` |
| API 层 | `admin.ts:90` | `requireAdminAuth` | **仅** Bearer token | 返回 401 JSON |

浏览器前端（Alpine.js）的写操作请求全部走 `credentials: 'include'`（仅发送 cookie），不携带 `Authorization: Bearer` 头。因此所有 POST/PATCH/DELETE 到 `/admin/upstreams`、`/admin/groups` 的请求均在 API 层被拦截，返回 401。

**受影响的操作：**

| 页面 | 操作 | HTTP 请求 |
|------|------|-----------|
| `upstream-form.html` | 新增/编辑 upstream | POST/PATCH `/admin/upstreams[/:id]` |
| `upstream.html` | 删除 upstream | DELETE `/admin/upstreams/:id` |
| `upstream.html` | 手动健康检查 | POST `/admin/upstreams/:id/check` |
| `upstream.html` | 启用/禁用 | PATCH `/admin/upstreams/:id` |
| `dashboard.html` / 外部 | 健康总览 | `GET /admin/health` |
| N/A | 管理 group（当前页面上无相关操作，但 API 存在同样问题） | POST/PATCH/DELETE `/admin/groups[/:name]` |

---

## 二、方案概述

**方案 A：让 API 认证层也接受 session cookie**

在 `requireAdminAuth` 的逻辑基础上增加 session cookie 回退校验，使浏览器发出的请求（带 cookie）也能通过 API 层的认证检查。

### 为什么不改前端

- 前端改动涉及 token 存储、过期刷新、所有 fetch 调用点修改，影响面大
- session cookie 已在页面层通过 `requireAdminPage` 的校验，在 API 层复用同一机制是自然延伸
- SameSite=Lax 的 cookie 已提供基本的 CSRF 防护

---

## 三、具体实施

### 3.1 涉及文件

| 文件 | 改动类型 |
|------|---------|
| `src/auth.ts` | 新增函数 |
| `src/admin.ts` | 替换调用 |
| `src/admin-ui/upstream-form.html` | 新增 session 过期处理 |

### 3.2 `src/auth.ts` — 新增 `requireAdminApiAuth`

在 `requireAdminAuth` 函数下方新增，逻辑与 `requireAdminPage` 一致，但失败时返回 JSON 401 而非 302 跳转：

```typescript
/**
 * API 层认证：优先检查 Bearer token，回退到 session cookie。
 * 供 handleAdminRequest 等 API handler 使用。
 */
export function requireAdminApiAuth(req: Request): Response | null {
  // 1. Bearer token 优先
  const token = extractBearer(req);
  if (token && token === ADMIN_TOKEN) return null;

  // 2. 回退到 session cookie（浏览器 admin UI 发出的请求）
  const cookies = parseCookie(req.headers.get('cookie'));
  const session = cookies.admin_session;
  if (session && verifySession(session, getClientIp(req))) return null;

  // 3. 两者均未通过 → 401 JSON
  return unauthorizedResponse();
}
```

**要点：**
- 函数签名与 `requireAdminAuth` 一致（`(req: Request) => Response | null`）
- 失败时复用已有的 `unauthorizedResponse()`，保持错误格式统一
- 不修改 `requireAdminAuth` 本身，保持外部 API 调用者的 Bearer-only 行为不变

### 3.3 `src/admin.ts` — 替换调用

```diff
- import { requireAdminAuth } from './auth';
+ import { requireAdminApiAuth } from './auth';
```

```diff
 export function handleAdminRequest(req: Request, url: URL): Promise<Response> | Response {
-  const authErr = requireAdminAuth(req);
+  const authErr = requireAdminApiAuth(req);
   if (authErr) return authErr;
   // ... 其余代码不变
```

### 3.4 其他文件（后端）

**无需改动**。`requireAdminAuth` 在 `admin.ts` 之外没有被引用（确认：仅 `admin.ts` 第 90 行一处调用），因此后端无需更新其他文件。

### 3.5 `src/admin-ui/upstream-form.html` — 前端 session 过期处理

**问题：** 如果用户浏览器中的 admin session 已过期，`requireAdminPage` 会返回 302 重定向到 `/admin/login`。默认情况下 `fetch` 会跟随该重定向，最终拿到登录页的 HTML。此时 `resp.ok = true`（200），前端会错误地将用户导航回 `upstreams` 列表页，随后又被 302 到登录页——路径迂回且体验突兀。

**修复：** 在 `saveUpstream()` 和 `init()` 两个函数中，都需在 `resp.ok` 之前增加 `resp.redirected` 判断——如果响应经过了重定向，说明 session 已失效，立即将页面跳转到登录页：

```diff
  async saveUpstream() {
    // ... 前端校验 ...

    this.formLoading = true;
    try {
      // ... 组装 body ...

      const resp = await fetch(url, {
        method,
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
+     // session 过期 → 重定向到登录页
+     if (resp.redirected) {
+       window.location.href = '/admin/login';
+       return;
+     }
      if (resp.ok) {
        window.location.href = '/admin/upstreams';
        return;
      }
      // ... 错误处理 ...
    } catch {
      this.formError = '网络错误，请重试';
    } finally {
      this.formLoading = false;
    }
  },
```

**原理：** `resp.redirected` 是 `Response` 的内置属性，当 fetch 跟随了至少一次重定向后该值为 `true`。在 admin API 中唯一可能触发重定向的就是 `requireAdminPage` 的 302 → `/admin/login`，因此这个判断足够安全。

**注意：** 同样的问题存在于 `upstreams.html` 中的 `doDelete()`、`checkSingle()`、`toggleActive()`、`refreshAll()` 等函数（这些函数当前使用 `await fetch(...)` 而不捕获 response 对象，session 过期时 fetch 跟随 302 到登录页拿到 200 OK 不会抛错，导致用户操作无反馈且状态不一致）。本方案的核心入口是新增/编辑表单，仅覆盖 `saveUpstream()` 和 `init()` 两处，其余可后续按需补充。

---

## 四、验证方案

### 4.1 启动服务

`ADMIN_TOKEN` 用于 Bearer 认证，`ADMIN_PASSWORD` 用于登录页密码校验（`checkPassword` 依赖它）。验证脚本需要登录获取 session cookie，因此**两者都必须设置**：

```bash
ADMIN_TOKEN=test-token ADMIN_PASSWORD=test-token bun run index.ts
```

### 4.2 测试场景

| 测试 | 操作 | 预期 |
|------|------|------|
| Bearer 认证（外部调用） | `curl -X POST -H "Authorization: Bearer test-token" -H "Content-Type: application/json" -d '{"name":"t1","base_url":"http://localhost:9999"}' http://localhost:8000/admin/upstreams` | 201 Created |
| 无认证（外部调用） | 同上，去掉 `Authorization` 头 | 302 重定向到 `/admin/login`（页面层 `requireAdminPage` 先拦截，浏览器应跟随；外部调用者通常视为未认证） |
| Cookie 认证（浏览器） | 1. POST `/admin/login` 获取 session cookie<br>2. 用该 cookie 调用 POST `/admin/upstreams` | 201 Created |
| PATCH / GET / 健康检查 | 用 cookie 调用对应端点 | 200 / 200 / 200 |
| 无效认证（外部调用） | `Authorization: Bearer wrong` + 无效 cookie | 302 跳转 `/admin/login` |

### 4.3 验证脚本

提供完整的 curl 验证脚本：

```bash
#!/bin/bash
# 启动：ADMIN_TOKEN=test-token ADMIN_PASSWORD=test-token bun run index.ts
TOKEN="test-token"
BASE="http://localhost:8000"

echo "=== 1. Bearer token: 创建 upstream ==="
curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/admin/upstreams" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"test-01","base_url":"http://localhost:9999"}'
echo " (预期 201)"

echo ""
echo "=== 2. 无认证: 创建 upstream ==="
curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/admin/upstreams" \
  -H "Content-Type: application/json" \
  -d '{"name":"test-02","base_url":"http://localhost:9999"}'
echo " (预期 302 —— 页面层 requireAdminPage 先拦截)"

echo ""
echo "=== 3. Session cookie: 创建 upstream ==="
# 先登录获取 cookie
COOKIE=$(curl -s -c - -X POST "$BASE/admin/login" \
  -H "Content-Type: application/json" \
  -d '{"password":"'"$TOKEN"'"}' | grep admin_session | awk '{print $NF}')
echo "Cookie: $COOKIE"

curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/admin/upstreams" \
  -H "Cookie: admin_session=$COOKIE" \
  -H "Content-Type: application/json" \
  -d '{"name":"test-03","base_url":"http://localhost:9999"}'
echo " (预期 201)"
```

---

## 五、回退方案

若改动引入问题，一键回退：

```bash
git revert <commit-hash>
```

因为只涉及后端 2 个文件、前端 1 个文件、共 4 处小改动（新增函数 + 修改 import + 修改调用 + 新增两个 `resp.redirected` 检查），回退无冲突风险。

---

## 六、风险与注意事项

| 风险 | 说明 | 缓解措施 |
|------|------|---------|
| Cookie 伪造 | 攻击者拿到 session cookie 后可调用管理 API | SameSite=Lax + HttpOnly 已启用；session 绑定 IP |
| 权限提升 | 低权限账号无法通过 Bearer 的，可能通过 cookie 绕过 | 当前无多用户体系，admin session 只有登录后才能拿到，等价于 Bearer 持有者 |
| CSRF | 表单提交可能被跨站利用 | SameSite=Lax 阻止跨站请求携带 cookie；写操作不是简单表单（JSON body + `Content-Type: application/json`），浏览器的跨站表单不会触发 |
| Session 过期 | 填写表单过程中 session 到期，`requireAdminPage` 返回 302，fetch 跟随后拿到登录页 HTML，前端误判为成功 | 3.5 节的 `resp.redirected` 检查可在所有写操作入口统一应用 |

### 6.1 技术债务记录

- **`requireAdminApiAuth` 与 `requireAdminPage` 逻辑重复：** 两个函数使用相同的认证校验逻辑（先 Bearer 再 cookie），仅失败响应不同。未来可提取内部共享函数统一维护，避免独立演进导致不一致。
- **前端 session 过期处理覆盖面不全：** 当前仅 `saveUpstream()` 和 `init()`（在 `upstream-form.html`）有 `resp.redirected` 检查，`upstreams.html` 中的 `doDelete()`、`checkSingle()`、`toggleActive()`、`refreshAll()`、`refreshList()` 已通过 `fetchOrLogin()` 包装器统一处理。
