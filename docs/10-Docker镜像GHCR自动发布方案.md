# Docker 镜像 GHCR 自动发布方案

## 修订记录

### 2026-06-26 — v3（复审修订）

- **建议 1**：修正远端验证 3 拉取测试命令 `docker run` 缺 `-d` 会阻塞 shell 的 bug，改为 `docker run -d` + `sleep 3` + `curl` + `docker stop`
- **建议 2**：新增"步骤 1+2 后：本地构建验证（push 前 gate）"小节，强制 push 前本地 `docker build` 通过才进入步骤 3
- **建议 3**：步骤 2 开头新增"操作前先 `cat Dockerfile` 确认现状"提示

### 2026-06-26 — v2（初审修订）

- **修复缺陷 1**：`tags:` 列表中 prerelease 条件表达式展开为空字符串会导致 buildx 失败。改为拆分两个 step（`if` 条件分支），避免空 tag。
- **修复缺陷 2**：决策记录"否决 workflow_dispatch ... 留作未来手动重推"语义矛盾，改为明确"YAGNI，未来按需重新评估"；回滚方案场景 1 补充 GHCR tag 手动删除步骤；新增"行为边界"小节明确 re-publish、删除 release、draft 等行为。
- **补充前置条件**：新增"实施前置条件"小节，列出仓库 Workflow permissions、首次 GHCR 包接受、私有包拉取等需在 GitHub UI 配置的项。
- **补充可见性策略**：明确 GHCR 包默认私有 + 公开方式。
- **补充提交策略**：明确三个文件合并为单个 commit 直接 push 到 main（无需 PR，纯基础设施变更）。
- **架构图同步**：方案设计的架构图更新为反映双 step 结构。
- **决策记录更新**：触发器行重新表述避免与回滚方案冲突。
- **并发控制补注**：明确该配置是防御性的，理论场景下 release 不会并发。

### 2026-06-26 — v1（初版）
- 初稿完成。

## 背景

### 当前状态

项目已有 `Dockerfile` 和 `docker-compose.yml`，支持本地构建和自托管部署，但**没有自动发布到镜像仓库的 CI/CD 流水线**。当前 `.github/workflows/ci.yml` 只在 main 分支的 push 和 PR 上跑测试和冒烟检查，不涉及任何 Docker 构建或推送。

### 待解决的问题

1. **缺少自动发布流程**：每次发布需要本地手动 `docker build` + `docker push`，不可追溯、易出错。
2. **缺少 `.dockerignore`**：当前构建上下文未做排除，整个仓库（含 `node_modules`、`.git`、`.pi`、`.codegraph` 等）被发送到 Docker daemon。其中 `start-local.sh` 文件虽然被 `.gitignore` 排除，但因不在 `.dockerignore` 中，会被发送到构建上下文；该文件包含硬编码的 `ADMIN_TOKEN` 和 `ADMIN_PASSWORD`，存在凭证泄漏隐患。
3. **Dockerfile 完整度不足**：
   - 把 `scripts/` 整个目录复制进了运行时镜像，但其中 `mock-upstream.ts` 和 `seed.ts` 仅用于开发测试
   - 没有 `HEALTHCHECK` 指令（虽然项目已有 `/health` HTTP 端点）
   - 没有 OCI `LABEL`，无法通过 `docker inspect` 获取镜像来源、版本、commit 等元数据

### 目标

- 在 GitHub Release 发布时自动构建并推送 Docker 镜像到 `ghcr.io/vixalie/upstream-cluster`
- 解决 `.dockerignore` 缺失导致的凭证泄漏和上下文膨胀问题
- 完善 Dockerfile（排除 `scripts/`、加 `HEALTHCHECK`、加 OCI `LABEL`）
- 与现有 `ci.yml` 解耦，发布失败不影响测试流水线

---

## 方案设计

### 命名空间与目标仓库

- **镜像仓库**：`ghcr.io/vixalie/upstream-cluster`
- **决策依据**：GHCR 包命名空间必须与 GitHub 仓库所有者一致才能利用 `GITHUB_TOKEN` 的 `packages: write` 权限推送。当前仓库 git 远程是 `git@github.com:vixalie/upstream-cluster.git`，所有者为 `vixalie`，故目标命名空间为 `ghcr.io/vixalie/upstream-cluster`。

### 可见性策略

GHCR 包**默认私有**。本方案不改变默认行为，即 `ghcr.io/vixalie/upstream-cluster` 推送到 GHCR 后默认为私有。

- **私有**：外部用户需 `docker login ghcr.io` 认证后才能 pull；同组织成员可见。
- **公开**：在 GitHub Packages 页面 → Package settings → Change visibility → Public。任何人可 pull，无需认证。

本方案**不在 CI 流程中设置可见性**（避免误公开）。如需公开，需在首次 push 后**手动**在 UI 中操作。

### 镜像 Tag 策略

Release 发布时推送两个 tag：

- `1.0.0`（精确版本号，从 git tag 去掉 `v` 前缀得到）
- `latest`（指向最新稳定 release）

**不推送** `<major>`（`1`）、`<major>.<minor>`（`1.0`）以及 `sha-xxxxx` 标签，理由是：项目当前用户群体小、滚动更新需求低，最小套件已足够；后续如有需要可低成本扩展。

**Pre-release 处理**：当 `github.event.release.prerelease == true`（如 `v2.0.0-rc.1`）时，**不推送 `latest` 标签**，仅推送精确版本号。这避免预发布版本被无意识标为 stable。

### 行为边界

明确以下行为边界，避免误操作：

1. **重新发布（re-publish）已存在的 release**：
   - GitHub 编辑已发布 release 并保存时，**会再次触发 `release.published` 事件**
   - 镜像会被静默覆盖（同名 tag 的新版本）
   - **视为预期行为**：用户主动重新发布 = 明确希望推送新镜像

2. **删除 release**：
   - 删除 GitHub Release **不会**自动删除已推送的 GHCR 镜像
   - 需手动到 GitHub Packages 页面删除 tag 或整个 package

3. **Draft release 不触发**：`release.published` 仅在 release 从 draft 转为 published 时触发，draft 状态下不会运行工作流。

4. **无法为已发布 release 重推镜像而不改 tag**：如需为同一 release 推送新镜像但 tag 不变（如基础镜像更新），当前工作流无法处理 — 需删除 release 重新发布，或临时切换到 `workflow_dispatch`（未实现）。

### 架构

```
GitHub Release Published
        │
        ▼
┌─────────────────────────────────────┐
│  release.yml workflow               │
│  (on: release.published)            │
│                                     │
│  1. checkout@v4                      │
│  2. 提取 VERSION + IS_PRERELEASE     │
│  3. setup-buildx-action@v3          │
│  4. login-action@v3 → ghcr.io       │
│  5. build-push-action@v6            │
│     - platforms: linux/amd64        │
│     - build-args: VERSION, REVISION │
│     - cache: type=gha               │
│     - 分支:                          │
│       if prerelease=false:          │
│         tags: <ver> + latest        │
│       if prerelease=true:           │
│         tags: <ver> only            │
└─────────────────────────────────────┘
        │
        ▼
ghcr.io/vixalie/upstream-cluster:1.0.0
ghcr.io/vixalie/upstream-cluster:latest       (仅 stable release)
ghcr.io/vixalie/upstream-cluster:2.0.0-rc.1   (prerelease 唯一 tag)
```

### Action 版本选型

| Action | 版本 | 选型理由 |
|--------|------|---------|
| `actions/checkout` | `@v4` | 当前 stable major；Node 20 runtime |
| `docker/login-action` | `@v3` | 当前 stable major；`registry: ghcr.io` 简化 GHCR 认证 |
| `docker/setup-buildx-action` | `@v3` | 单架构也推荐；启用 `type=gha` 缓存、便于未来扩展多架构 |
| `docker/build-push-action` | `@v6` | 当前 stable major；原生支持 GHA 缓存和 OCI LABEL 注入 |

### 权限模型

工作流使用最小权限原则：

```yaml
permissions:
  contents: read      # 检出代码所需
  packages: write     # 推送 GHCR 必需
```

`GITHUB_TOKEN` 由 GitHub Actions 自动提供，无需手动创建 secret；工作流结束后自动过期。

### 并发控制

```yaml
concurrency:
  group: release-${{ github.event.release.tag_name }}
  cancel-in-progress: false
```

按 release tag 锁，防止同版本并发推送造成镜像内容不一致；`cancel-in-progress: false` 避免误取消正在进行的发布。

**说明**：此配置是**防御性**的，release 事件由 GitHub UI 触发，实际场景下几乎不可能并发（不同 release 会推不同 tag，无需互斥）。保留是为防止未来加入 `workflow_dispatch` 等其他触发方式时出现竞态。

### Dockerfile HEALTHCHECK 设计

使用 bun 直接调用 `/health` 端点（避免引入 `curl` 或 `wget` 增加镜像体积）：

```dockerfile
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "fetch('http://localhost:'+(process.env.PORT||'8000')+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
```

参数对齐 `HEALTH_CHECK_INTERVAL=15000` 和 `HEALTH_CHECK_TIMEOUT=5000` 默认值；`start-period=10s` 留出数据库初始化和服务启动时间。

### OCI LABEL 设计

通过 `ARG VERSION` 和 `ARG REVISION` 在 build 时从 CI 注入，实现每次发布自动带元数据：

```dockerfile
ARG VERSION=""
ARG REVISION=""

LABEL org.opencontainers.image.source="https://github.com/vixalie/upstream-cluster"
LABEL org.opencontainers.image.title="upstream-cluster"
LABEL org.opencontainers.image.description="LLM upstream proxy with health checking and load balancing"
LABEL org.opencontainers.image.licenses="Apache-2.0"
LABEL org.opencontainers.image.version="${VERSION}"
LABEL org.opencontainers.image.revision="${REVISION}"
```

CI 调用方式：

```yaml
build-args: |
  VERSION=${{ steps.meta.outputs.VERSION }}
  REVISION=${{ github.sha }}
```

### .dockerignore 设计原则

按"绝对不应进入构建上下文"分组：
- VCS 元数据：`.git`、`.gitignore`、`.gitattributes`、`.github`
- 依赖：所有 lockfile 与 `node_modules`
- 文档：`*.md`、`docs/`、`LICENSE`
- 测试：`coverage/`、`.nyc_output`、`tests/`
- Dev 工具：`.pi/`、`.opencode/`、`.reasonix/`、`.codegraph/`、`start-local.sh`
- 环境：`.env*`（除 `.env.example`）
- 数据库：本地 SQLite 文件
- Dev 脚本：`scripts/`（运行时镜像不需要）
- 杂项：IDE 配置、OS 临时文件、日志

---

## 实施前置条件

在执行实施步骤前，需在 GitHub 仓库 UI 中确认以下配置。**这些是 GitHub 侧的配置，不是代码变更**：

1. **Workflow permissions**：仓库 `Settings → Actions → General → Workflow permissions` 必须设为 **"Read and write permissions"**。默认值可能仅授予 `contents: read`，不足以触发 `packages: write`。

2. **接受 GHCR 包创建**：首次 `docker push` 时，GitHub 会要求 owner 在 `Settings → Packages` 中确认接受容器的创建。如未接受，push 会报 403 错误。

3. **私有包拉取**（仅自托管用户）：GHCR 包默认为私有。外部用户拉取前需先 `docker login ghcr.io` 认证。如需公开，在 GitHub Packages 页面 → Package settings → Change visibility → Public。

4. **GitHub 账户状态**：仓库 owner `vixalie` 需有有效 2FA 配置；如归属启用 SSO 的组织，组织策略可能限制 `GITHUB_TOKEN` 权限范围。

---

## 实施步骤

### 提交策略

本次变更合并为**单个 commit**（3 个文件）直接 push 到 `main`，**无需 PR**：

- 三个文件是同一职责（"建立 GHCR 发布流水线"），分拆无意义
- 这是纯基础设施配置变更，不修改运行时逻辑，PR review 价值低
- 如团队流程要求 PR，可在 PR 中合并后再 push

**建议 commit message**：

```
chore(ci): 搭建 Docker 镜像发布到 GHCR 的 release 流水线

- 新增 .github/workflows/release.yml: release.published 时构建并推送镜像
- 新增 .dockerignore: 排除 dev 文件与凭证风险文件
- 完善 Dockerfile: 排除 scripts/、加 HEALTHCHECK、加 OCI LABEL
```

### 步骤 1：创建 `.dockerignore`

**路径**：`<repo-root>/.dockerignore`（新建文件）

**完整内容**：

```
# Git / VCS
.git
.gitignore
.gitattributes
.github

# Node/Bun 依赖
node_modules
bun.lockb
package-lock.json
yarn.lock
pnpm-lock.yaml

# 构建产物
dist
build
out
*.tsbuildinfo

# 测试
coverage
.nyc_output
tests/

# 文档 / 许可
docs/
*.md
LICENSE
THIRD_PARTY_LICENSES.md

# IDE / OS
.vscode
.idea
*.swp
*.swo
.DS_Store

# Agent / 工具配置
.pi
.opencode
.reasonix
.codegraph

# 本地启动脚本（含硬编码凭证）
start-local.sh

# 环境变量
.env
.env.*
!.env.example

# 日志
*.log
npm-debug.log*
bun-debug.log*

# 本地 SQLite 数据库
*.db
*.db-*
*.db-journal
*.db-wal
*.db-shm

# Dev 脚本（运行时镜像不需要）
scripts/
```

### 步骤 2：修改 `Dockerfile`

**路径**：`<repo-root>/Dockerfile`

> **操作前**：先确认当前 Dockerfile 状态：
> ```bash
> cat Dockerfile
> git status Dockerfile
> ```
> 确认看到的是最新提交版本，且无未提交的本地修改（避免基于过时基准做改动）。

**改动 2.1**：删除 `COPY scripts/ ./scripts/` 一行（位于 build 阶段的源码拷贝区）。

**改动 2.2**：在最终阶段（第二个 `FROM oven/bun:1.3` 之后，`WORKDIR /app` 之前）插入 OCI LABEL 与 `ARG`：

```dockerfile
ARG VERSION=""
ARG REVISION=""

LABEL org.opencontainers.image.source="https://github.com/vixalie/upstream-cluster"
LABEL org.opencontainers.image.title="upstream-cluster"
LABEL org.opencontainers.image.description="LLM upstream proxy with health checking and load balancing"
LABEL org.opencontainers.image.licenses="Apache-2.0"
LABEL org.opencontainers.image.version="${VERSION}"
LABEL org.opencontainers.image.revision="${REVISION}"
```

**改动 2.3**：在 `EXPOSE 8000` 之后、`VOLUME ["/data"]` 之前插入 `HEALTHCHECK`：

```dockerfile
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "fetch('http://localhost:'+(process.env.PORT||'8000')+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
```

### 步骤 1+2 后：本地构建验证（push 前 gate）

在执行步骤 3（创建 `release.yml` 并 push）之前，**必须**先在本地完成以下验证。CI 构建慢且消耗 Actions 分钟数，本地 30 秒可发现的问题不应推到 CI：

```bash
# 1. 构建镜像（验证 Dockerfile + .dockerignore 正确性）
docker build -t upstream-cluster:test .

# 2. 启动并冒烟（验证 HEALTHCHECK 路径与启动配置）
docker run -d --rm --name smoke \
  -e ADMIN_TOKEN=test -p 8000:8000 \
  -v smoke-data:/data upstream-cluster:test
sleep 5
curl -sf http://localhost:8000/health && echo " OK" || echo " FAIL"
docker stop smoke && docker volume rm smoke-data

# 3. 确认 OCI LABEL 已写入
docker inspect upstream-cluster:test \
  --format='{{index .Config.Labels "org.opencontainers.image.title"}}'
# 预期输出：upstream-cluster
```

**判定标准**：
- ✅ 三步全部通过 → 进入步骤 3（commit + push + 触发 release）
- ❌ 任意一步失败 → 修复后重跑，不要带病 push

### 步骤 3：创建 `.github/workflows/release.yml`

**路径**：`<repo-root>/.github/workflows/release.yml`（新建文件）

**完整内容**：

```yaml
name: Publish Docker image to GHCR

on:
  release:
    types: [published]

permissions:
  contents: read
  packages: write

env:
  REGISTRY: ghcr.io
  IMAGE_NAME: vixalie/upstream-cluster

concurrency:
  group: release-${{ github.event.release.tag_name }}
  cancel-in-progress: false

jobs:
  publish:
    runs-on: ubuntu-latest

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Extract metadata
        id: meta
        run: |
          VERSION=${GITHUB_REF_NAME#v}
          echo "VERSION=$VERSION" >> "$GITHUB_OUTPUT"
          echo "IS_PRERELEASE=${{ github.event.release.prerelease }}" >> "$GITHUB_OUTPUT"

      - name: Set up Docker Buildx
        uses: docker/setup-buildx-action@v3

      - name: Log in to GHCR
        uses: docker/login-action@v3
        with:
          registry: ${{ env.REGISTRY }}
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}

      - name: Build and push (stable release)
        if: steps.meta.outputs.IS_PRERELEASE == 'false'
        uses: docker/build-push-action@v6
        with:
          context: .
          platforms: linux/amd64
          push: true
          tags: |
            ghcr.io/${{ env.IMAGE_NAME }}:${{ steps.meta.outputs.VERSION }}
            ghcr.io/${{ env.IMAGE_NAME }}:latest
          build-args: |
            VERSION=${{ steps.meta.outputs.VERSION }}
            REVISION=${{ github.sha }}
          cache-from: type=gha
          cache-to: type=gha,mode=max

      - name: Build and push (prerelease)
        if: steps.meta.outputs.IS_PRERELEASE == 'true'
        uses: docker/build-push-action@v6
        with:
          context: .
          platforms: linux/amd64
          push: true
          tags: ghcr.io/${{ env.IMAGE_NAME }}:${{ steps.meta.outputs.VERSION }}
          build-args: |
            VERSION=${{ steps.meta.outputs.VERSION }}
            REVISION=${{ github.sha }}
          cache-from: type=gha
          cache-to: type=gha,mode=max
```

---

## 验证标准

### 本地验证

1. **Dockerfile 仍可构建**：
   ```bash
   docker build -t upstream-cluster:test .
   ```
   预期：构建成功，无 `scripts/` 内容进入最终层。

2. **运行时镜像大小对比**（可选）：在改动前后各构建一次，对比 `docker images` 显示的镜像大小；预期改动后更小（移除了 `scripts/`）。

3. **HEALTHCHECK 正常**：
   ```bash
   docker run -d --name test --rm \
     -e ADMIN_TOKEN=test -p 8000:8000 \
     -v test-data:/data upstream-cluster:test
   sleep 15
   docker inspect --format='{{.State.Health.Status}}' test
   ```
   预期：返回 `healthy`。

4. **OCI LABEL 正确写入**：
   ```bash
   docker inspect upstream-cluster:test \
     --format='{{index .Config.Labels "org.opencontainers.image.version"}}'
   docker inspect upstream-cluster:test \
     --format='{{index .Config.Labels "org.opencontainers.image.revision"}}'
   ```
   预期：返回传入的 `VERSION` 和 `REVISION`（本地构建时为空字符串，使用 `--build-arg VERSION=...` 传入可验证）。

5. **`.dockerignore` 生效**：
   ```bash
   docker build --no-cache --progress=plain -t upstream-cluster:test . 2>&1 | grep -E "transferring context|DONE"
   ```
   预期：构建上下文大小显著小于改动前（无 `node_modules`、`.git` 等）。

### 远端验证

1. **触发条件正确**：在 GitHub 上 Draft 一个 Release 不应触发工作流；将 Draft 改为 Published 才应触发。
2. **Tag 推送正确**：
   - 在 GitHub Packages 页面（`https://github.com/vixalie/upstream-cluster/pkgs/container/upstream-cluster`）可见 `1.0.0` 和 `latest` 两个 tag（prerelease 仅可见 `1.0.0-rc.1`）。
3. **拉取测试**：
   ```bash
   docker pull ghcr.io/vixalie/upstream-cluster:latest
   docker run -d --rm --name test -e ADMIN_TOKEN=test -p 8000:8000 \
     ghcr.io/vixalie/upstream-cluster:latest
   sleep 3
   curl -sf http://localhost:8000/health
   docker stop test
   ```
   预期：返回 `{"status":"ok"}`。
4. **HEALTHCHECK 在 GHCR 镜像中正常工作**：与本地验证步骤 3 一致。
5. **构建缓存生效**：第二次发布时构建时间显著缩短（`type=gha` 命中）。

### 安全性验证

- 在 GitHub Actions 日志中确认**没有**任何敏感变量（如 `ADMIN_TOKEN`、`ADMIN_PASSWORD`）被打印
- 确认 `docker history` 中没有 `start-local.sh` 或其他凭证文件层

---

## 回滚方案

### 场景 1：工作流触发异常（如误触发）

误触发处理分**两步**（镜像与 release 是独立资源，必须分别清理）：

1. **撤销源头**：删除对应的 GitHub Release
   - GitHub UI → Releases → 对应 release → Delete release
2. **清理已推送的镜像**（如已推送）：
   - 访问 https://github.com/vixalie/upstream-cluster/pkgs/container/upstream-cluster
   - 点击污染的 tag（如 `1.0.0-rc.1`）→ Delete tag version
   - 或删除整个 package（最彻底，会一并删除所有 tag 和历史）

**注意**：删除 release **不会**自动删除已推送的 GHCR 镜像，两者是独立资源。

如需彻底禁用工作流：在 `.github/workflows/release.yml` 顶部添加 `if: false` 临时禁用，或将文件 rename 为 `.disabled`。

### 场景 2：Dockerfile 改动导致镜像运行异常

**本地快速回滚**：
```bash
git revert <commit-sha>     # 回滚 Dockerfile 改动
git push origin main
```

**紧急绕过**：
- 修改 `docker-compose.yml` 中 `build: .` 为 `image: ghcr.io/vixalie/upstream-cluster:1.0.0`（即上一次可用的 release tag）
- 发布 patch 版本

### 场景 3：.dockerignore 导致构建失败

`.dockerignore` 误排除了必需文件会导致 `COPY` 失败（构建报错）。

**排查命令**：
```bash
docker build --no-cache --progress=plain -t test . 2>&1 | grep -i "not found\|forbidden"
```

**回滚**：删除 `.dockerignore` 文件即可（Docker 会回退到全量构建），不阻塞其他变更。

### 场景 4：GHCR 凭证/权限问题

- 确认仓库 Settings → Actions → General → Workflow permissions 为 "Read and write permissions"
- 确认仓库 Settings → Packages → 接受容器仓库创建（首次推送时 GitHub 会要求确认）
- 如仍失败：考虑切换到 `CR_PAT`（Personal Access Token with `write:packages` scope），通过 `secrets.CR_PAT` 注入

---

## 决策记录

| 决策点 | 选择 | 否决方案 | 否决理由 |
|--------|------|---------|---------|
| GHCR 命名空间 | `vixalie/upstream-cluster` | `upstream-cluster/upstream-cluster` | 需要新建 GitHub org 并迁移仓库，流程重 |
| Tag 策略 | `1.0.0` + `latest` | 完整套件 `1`/`1.0`/`1.0.0`/`latest`/`sha-xxx` | 当前用户群体小，最小套件已足够；按需可扩展 |
| 触发器 | `release.published` | `release.created` / `workflow_dispatch` | `created` 触发时机复杂且 draft 转换行为不稳定；`workflow_dispatch` 当前 YAGNI，未来按需重新评估 |
| Prerelease 行为 | 跳过 `latest` | 始终打 `latest` | 标准做法，避免预发布版本污染 stable 标签 |
| 工作流文件位置 | 新建 `release.yml` | 扩展 `ci.yml` | 职责分离；测试与发布解耦，发布失败不影响 main 分支测试 |
| Dockerfile HEALTHCHECK 实现 | bun -e 调用 `/health` | 安装 `curl` / `wget` | 避免增加镜像体积；`oven/bun` 基础镜像已含 bun |
| Action 版本 | 各自最新 stable (v4/v3/v3/v6) | pin 到具体 minor 版本 | 平衡稳定性与维护成本；后续可按需 pin |
| 缓存后端 | `type=gha` | `type=registry` | GHA 缓存免费、配置简单；无需额外 registry 配额 |
| 单架构 | 显式 `platforms: linux/amd64` | 依赖默认 | 明确意图；未来切换 runner 不影响镜像架构 |
新评估 |
| Prerelease 行为 | 跳过 `latest` | 始终打 `latest` | 标准做法，避免预发布版本污染 stable 标签 |
| 工作流文件位置 | 新建 `release.yml` | 扩展 `ci.yml` | 职责分离；测试与发布解耦，发布失败不影响 main 分支测试 |
| Dockerfile HEALTHCHECK 实现 | bun -e 调用 `/health` | 安装 `curl` / `wget` | 避免增加镜像体积；`oven/bun` 基础镜像已含 bun |
| Action 版本 | 各自最新 stable (v4/v3/v3/v6) | pin 到具体 minor 版本 | 平衡稳定性与维护成本；后续可按需 pin |
| 缓存后端 | `type=gha` | `type=registry` | GHA 缓存免费、配置简单；无需额外 registry 配额 |
| 单架构 | 显式 `platforms: linux/amd64` | 依赖默认 | 明确意图；未来切换 runner 不影响镜像架构 |
