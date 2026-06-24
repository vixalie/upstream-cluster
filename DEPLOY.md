# DEPLOY.md

> Upstream Cluster 部署指南

## 环境变量参考

| 变量 | 默认值 | 必填 | 说明 |
|------|--------|------|------|
| `PORT` | `8000` | 否 | HTTP 监听端口 |
| `DB_PATH` | `./upstream.db` | 否 | SQLite 数据库文件路径 |
| `ADMIN_TOKEN` | — | 是（公网） | 管理 API Bearer token。脚本和 curl 工具使用 |
| `ADMIN_PASSWORD` | — | 是（公网） | UI 登录密码。未设置时不启 UI 认证（仅内网） |
| `HEALTH_CHECK_INTERVAL` | `15000` | 否 | 健康检查周期（毫秒） |
| `HEALTH_CHECK_TIMEOUT` | `5000` | 否 | 每次健康检查请求的超时（毫秒） |
| `RECOVERY_THRESHOLD` | `3` | 否 | 恢复健康所需的连续成功次数 |
| `STARTUP_CHECK_TIMEOUT` | `0` | 否 | 启动时等待健康检查完成的超时（毫秒）。`0` 表示不等待 |

> **必填规则**：`ADMIN_TOKEN` 和 `ADMIN_PASSWORD` 二选一必须设置。`ADMIN_TOKEN` 默认与 `ADMIN_PASSWORD` 相同（如果只设了 `ADMIN_PASSWORD`）。公网部署必须都设。

## 快速部署（AutoDL）

### 前置条件

- Bun 运行时（或使用编译后的二进制）
- SQLite（Bun 内置，无需额外安装）

### 步骤

```bash
# 1. 克隆项目
git clone <repo-url> llm-proxy
cd llm-proxy

# 2. 安装依赖
bun install

# 3. 设置环境变量
export ADMIN_TOKEN=$(openssl rand -hex 32)
export ADMIN_PASSWORD=$(openssl rand -hex 32)

# 4. 启动
bun run index.ts
```

## 二进制部署（无 Bun 环境）

### 当前限制

Bun `--compile` 在 v1.3 中**不自动嵌入** `Bun.file(path.join(import.meta.dir, 'admin-ui/...'))` 动态读取的目录文件。管理 UI 页面在二进制中会 404。

### 方案 A：使用 Bun 运行（推荐）

直接拷贝项目目录，在目标机器安装 Bun：

```bash
# 目标机器
curl -fsSL https://bun.sh/install | bash
git clone <repo> llm-proxy && cd llm-proxy
bun install
ADMIN_TOKEN=xxx bun run index.ts
```

### 方案 B：二进制 + admin-ui 目录一同部署

```bash
# 构建二进制
bun build --compile --outfile llm-proxy index.ts

# 部署时
# - 拷贝 llm-proxy
# - 拷贝 src/admin-ui/ 目录
# 二进制运行时通过 import.meta.dir 解析路径

# 注意：需要修改 admin-ui.ts 让 import.meta.dir 指向二进制同级目录
# 当前实现：const UI_DIR = path.join(import.meta.dir, 'admin-ui');
# 这在二进制中解析为 /$bunfs/root/admin-ui，文件不存在
```

> **待实现**：改用 `with { type: "file" }` 显式嵌入每个文件，或在 build 脚本中内联 HTML/CSS/JS。

### 方案 C：使用 Docker 镜像

参考下面的 Docker 部署章节。

## Docker 部署

### Dockerfile（示例）

```dockerfile
FROM oven/bun:1.3

WORKDIR /app

# 拷贝项目
COPY package.json ./
COPY index.ts ./
COPY src ./src
COPY scripts ./scripts

RUN bun install

ENV PORT=8000
ENV DB_PATH=/data/upstream.db

EXPOSE 8000

# 数据卷：持久化 SQLite
VOLUME ["/data"]

CMD ["bun", "run", "index.ts"]
```

### docker-compose.yml（示例）

```yaml
version: "3.8"
services:
  llm-proxy:
    build: .
    ports:
      - "8000:8000"
    environment:
      ADMIN_TOKEN: "${ADMIN_TOKEN:?Set ADMIN_TOKEN in .env}"
      ADMIN_PASSWORD: "${ADMIN_PASSWORD:?Set ADMIN_PASSWORD in .env}"
    volumes:
      - ./data:/data
    restart: unless-stopped
```

## 生产环境检查清单

部署前确认：

- [ ] `ADMIN_PASSWORD` 已设置为强密码（推荐 32+ 字符随机）
- [ ] `ADMIN_TOKEN` 与 `ADMIN_PASSWORD` 设置为不同值（避免泄露关联）
- [ ] `DB_PATH` 指向持久化路径（数据卷）
- [ ] HTTPS 已配置（Caddy / Nginx / Cloudflare Tunnel / Tailscale Funnel）
- [ ] 公网部署已配置反向代理的 IP 白名单（限制 `/admin` 访问）
- [ ] 日志已重定向到日志收集系统
- [ ] `STARTUP_CHECK_TIMEOUT` 已根据 K8s readiness probe 需求配置

## 安全建议

| 威胁 | 缓解 |
|------|------|
| 公网部署无 HTTPS | 密码和 session 在明文传输中完全失效，必须配置 TLS |
| 管理 API 路径暴露 | 通过反向代理限制 `/admin` 仅允许内网 IP |
| SQLite 文件泄露 | 文件权限设为 600，限制进程用户读/写 |
| 上游 API key 泄露 | 定期轮换 key；DB 文件加密备份 |
| 暴力破解管理密码 | 30s 锁定（3 次失败后）；强密码策略 |

## 启动验证

```bash
# 健康探针
curl http://localhost:8000/health
# 预期：{"status":"ok"}

# 管理 API（替换 token）
curl http://localhost:8000/admin/health \
  -H "Authorization: Bearer <ADMIN_TOKEN>"
# 预期：{"total":0,"healthy":0,"unhealthy":0,"groups":[...]}

# 浏览器打开管理面板
# http://<host>:8000/admin → 登录页
```

## 优雅关闭

```bash
# SIGTERM 触发优雅关闭
kill -TERM <pid>

# 进程会停止接受新连接，等待 in-flight 请求完成，然后退出
# 日志输出 "Shutting down gracefully..."
```

## 故障排查

| 症状 | 原因 | 解决 |
|------|------|------|
| `ADMIN_TOKEN or ADMIN_PASSWORD must be set` | 启动时未设 token | 设置 `ADMIN_TOKEN` 或 `ADMIN_PASSWORD` 环境变量 |
| 启动报 `SQLITE_BUSY` | DB 文件被另一个进程锁住 | 确保没有其他实例在用同一个 DB_PATH |
| 管理 UI 404 | 二进制部署时 admin-ui 文件未内嵌 | 改用 `bun run index.ts` 而非编译二进制；或使用 `with { type: "file" }` 改写 admin-ui.ts |
| `/v1/models` 返回空 | 没有任何 healthy upstream | 等待健康检查完成（首次需 15s）或注册可达的 upstream |
| `ECONNREFUSED` 到 upstream | upstream 不可达 | 检查 base_url 拼写、端口、网络连通性 |

## 参考

- `docs/1-详细需求记录.md` — 完整需求规格
- `docs/2-路线图.md` — Phase 规划
- `docs/9-Phase-4-打磨实施方案.md` — 当前阶段实施细节
