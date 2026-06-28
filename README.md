# Upstream Cluster

> 聚合多个 OpenAI 兼容 LLM 上游为单一 URL，自动检测可用性，提供管理 API 和管理界面。

[![Docker Image](https://img.shields.io/badge/docker-ghcr.io%2Fvixalie%2Fupstream--cluster-2496ED?logo=docker&logoColor=white)](https://ghcr.io/vixalie/upstream-cluster)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](./LICENSE)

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

## 快速开始（Docker 推荐）

```bash
# 1. 克隆项目
git clone <repo-url> upstream-cluster && cd upstream-cluster

# 2. 创建 .env（必填 ADMIN_TOKEN，公网再补 ADMIN_PASSWORD）
cat > .env << EOF
ADMIN_TOKEN=$(openssl rand -hex 32)
ADMIN_PASSWORD=$(openssl rand -hex 32)
EOF

# 3. 拉取预构建镜像并启动（默认 HOST_PORT:PORT = 8000:8000）
docker compose up -d

# 4. 查看日志
docker compose logs -f
```

预构建镜像：`ghcr.io/vixalie/upstream-cluster:0.1.0`，版本号跟随 git tag。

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

| 变量 | 默认值 | 必填 | 说明 |
|------|--------|------|------|
| `PORT` | `8000` | 否 | 容器内 HTTP 监听端口 |
| `HOST_PORT` | `8000` | 否 | docker-compose 宿主机侧端口映射；进程本身不读 |
| `DB_PATH` | `./upstream.db` | 否 | SQLite 数据库文件路径 |
| `ADMIN_TOKEN` | — | 是（公网） | 管理 API Bearer token。脚本和 curl 工具使用 |
| `ADMIN_PASSWORD` | — | 是（公网） | UI 登录密码。未设置时不启 UI 认证（仅内网） |
| `HEALTH_CHECK_INTERVAL` | `15000` | 否 | 健康检查周期（毫秒） |
| `HEALTH_CHECK_TIMEOUT` | `5000` | 否 | 每次健康检查请求的超时（毫秒） |
| `RECOVERY_THRESHOLD` | `3` | 否 | 恢复健康所需的连续成功次数 |
| `STARTUP_CHECK_TIMEOUT` | `0` | 否 | 启动时等待健康检查完成的超时（毫秒）。`0` 表示不等待 |

> **必填规则**：`ADMIN_TOKEN` 和 `ADMIN_PASSWORD` 二选一必须设置。`ADMIN_TOKEN` 默认与 `ADMIN_PASSWORD` 相同（如果只设了 `ADMIN_PASSWORD`）。公网部署必须都设。

完整变量约束（含端口范围、超时关系等业务校验）见 [.env.example](./.env.example)。
完整部署文档：[DEPLOY.md](./DEPLOY.md)。

## Docker 部署

项目使用预构建镜像，托管在 GitHub Container Registry：

- 镜像：`ghcr.io/vixalie/upstream-cluster:0.1.0`
- compose 文件已默认使用该镜像（无需本地 `docker build`）

### 端口映射

`docker-compose.yml` 的端口映射为 `"${HOST_PORT:-8000}:${PORT:-8000}"`：

- `HOST_PORT` — 宿主机侧端口（默认 8000）
- `PORT` — 容器内进程监听端口（默认 8000）
- 两者解耦：可在不重启容器的情况下把宿主机侧换成其他端口
- `HOST_PORT=0` 让 Docker 自动分配宿主机端口

### 持久化

SQLite 数据库存储在容器内 `/data` 目录，compose 文件挂载到名为 `llm-proxy-data` 的 named volume，容器重启后数据不丢失。

### 自定义构建

```bash
docker build -t upstream-cluster .
docker run -d \
  --name llm-proxy \
  -p 8000:8000 \
  -e ADMIN_TOKEN="$(openssl rand -hex 32)" \
  -e ADMIN_PASSWORD="$(openssl rand -hex 32)" \
  -v llm-proxy-data:/data \
  upstream-cluster
```

数据卷管理、备份命令、生产环境清单、HTTPS / 反向代理建议、故障排查 → [DEPLOY.md](./DEPLOY.md)。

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

## 本地开发

不通过 Docker，直接用 Bun 跑：

```bash
# 1. 安装 Bun（如未安装）
curl -fsSL https://bun.sh/install | bash

# 2. 克隆并安装依赖
git clone <repo-url> upstream-cluster && cd upstream-cluster
bun install

# 3. 设置环境变量并启动
export ADMIN_TOKEN=$(openssl rand -hex 32)
export ADMIN_PASSWORD=$(openssl rand -hex 32)
bun run index.ts
```

测试与本地辅助命令：

```bash
bun test                                # 运行测试（tests/）
bun run scripts/mock-upstream.ts        # 启动 mock upstream 用于本地联调
bun run scripts/seed.ts                 # 用示例 upstream 填充数据库
```

> 注：二进制部署（`bun build --compile`）目前不推荐——`Bun.file()` 动态读取的 admin-ui 文件不会内嵌进编译产物，导致管理 UI 404。生产部署请用 Docker。

## 许可

Apache License 2.0 — 详见 [LICENSE](./LICENSE) 文件。

第三方依赖的许可信息：

- 本项目使用 [Bun](https://bun.sh)（MIT License）作为运行时
- SQLite（Public Domain）作为嵌入式数据库

完整的第三方许可列表见 [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)。
