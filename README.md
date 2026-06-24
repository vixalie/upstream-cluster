# Upstream Cluster

> 聚合多个 OpenAI 兼容 LLM 上游为单一 URL，自动检测可用性，提供管理 API 和管理界面。

---

## 功能特性

- **代理转发**：流式 SSE + 非流式，自动取消传播
- **健康检查**：定时主动检查 + 被动失败标记，连续 3 次成功自动恢复
- **分组路由**：`/default/v1/chat/completions` 和 `/llama/v1/chat/completions` 等按组隔离
- **管理 API**：CRUD upstream、CRUD group、健康总览
- **管理 UI**：Alpine.js + HTMX，浏览器可视化操作
- **模型聚合**：`GET /v1/models` 跨 upstream 聚合，30s 缓存
- **认证体系**：UI 密码登录 + API Bearer token，独立认证通道
- **暴力破解防护**：30s 锁定（3 次失败后）+ 锁定时间指数递增

## 快速开始

```bash
# 1. 安装 Bun（如未安装）
curl -fsSL https://bun.sh/install | bash

# 2. 克隆并安装依赖
git clone <repo-url> llm-proxy && cd llm-proxy
bun install

# 3. 设置环境变量并启动
export ADMIN_TOKEN=$(openssl rand -hex 32)
export ADMIN_PASSWORD=$(openssl rand -hex 32)
bun run index.ts
```

访问：

- 健康探针：`http://localhost:8000/health`
- 管理面板：`http://localhost:8000/admin`（输入 `ADMIN_PASSWORD` 登录）
- 代理端点：`http://localhost:8000/v1/chat/completions`（默认组，使用 `ADMIN_TOKEN` 作为 Bearer）

## 注册第一个 upstream

```bash
curl -X POST http://localhost:8000/admin/upstreams \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "autodl-1",
    "base_url": "http://your-upstream:8000",
    "group": "default"
  }'
```

等待 15 秒健康检查完成，即可通过 `/v1/chat/completions` 访问该 upstream。

## 配置

所有配置通过环境变量：

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `8000` | HTTP 监听端口 |
| `DB_PATH` | `./upstream.db` | SQLite 数据库路径 |
| `ADMIN_TOKEN` | — | API Bearer token（必填） |
| `ADMIN_PASSWORD` | — | UI 登录密码（公网必填） |
| `HEALTH_CHECK_INTERVAL` | `15000` | 健康检查周期（毫秒） |
| `HEALTH_CHECK_TIMEOUT` | `5000` | 健康检查超时（毫秒） |
| `RECOVERY_THRESHOLD` | `3` | 恢复健康所需连续成功次数 |
| `STARTUP_CHECK_TIMEOUT` | `0` | 启动时等待健康检查的超时（毫秒） |

完整文档：[DEPLOY.md](./DEPLOY.md)

## API 概览

### 代理端点

```
POST /v1/chat/completions       # 转发到 default 组健康 upstream
POST /v1/embeddings              # 转发到 default 组健康 upstream
GET  /v1/models                  # 聚合 default 组所有 upstream 的模型

POST /:group/v1/chat/completions  # 转发到指定组健康 upstream
GET  /:group/v1/models             # 聚合指定组 upstream 的模型
```

认证：Bearer token（ADMIN_TOKEN 或 group API key）

### 管理端点

```
POST   /admin/upstreams            # 注册 upstream
GET    /admin/upstreams            # 列出
GET    /admin/upstreams/:id        # 查看单个
PATCH  /admin/upstreams/:id        # 更新
DELETE /admin/upstreams/:id        # 软删除
POST   /admin/upstreams/:id/check  # 手动健康检查
GET    /admin/health               # 健康总览
GET    /admin/groups               # 分组列表
```

认证：Bearer token（ADMIN_TOKEN）

### 管理 UI

```
GET /admin          → 仪表盘（健康统计 + 分组卡片）
GET /admin/upstreams → upstream 列表
GET /admin/upstreams/new → 新建表单
GET /admin/upstreams/:id → 编辑表单
```

认证：Session cookie（密码登录后获取）

## 文档

- [DEPLOY.md](./DEPLOY.md) — 完整部署指南
- [docs/1-详细需求记录.md](./docs/1-详细需求记录.md) — 需求规格
- [docs/2-路线图.md](./docs/2-路线图.md) — 阶段规划
- [docs/9-Phase-4-打磨实施方案.md](./docs/9-Phase-4-打磨实施方案.md) — 当前阶段实施

## 开发

```bash
# 运行测试
bun test

# 启动 mock upstream（用于本地测试）
bun run scripts/mock-upstream.ts

# 构建单二进制
bun build --compile --outfile llm-proxy index.ts
```

## 许可

Apache License 2.0 — 详见 [LICENSE](./LICENSE) 文件。

第三方依赖的许可信息：

- 本项目使用 [Bun](https://bun.sh)（MIT License）作为运行时
- SQLite（Public Domain）作为嵌入式数据库

完整的第三方许可列表见 [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)。
