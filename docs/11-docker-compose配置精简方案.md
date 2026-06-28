# docker-compose 配置精简方案

## 背景

### 当前状态

`docker-compose.yml` 的 `services.llm-proxy.environment` 块显式列出 8 个环境变量；其中 4 个使用 `${VAR:-数字}` 语法提供数字默认值（`HEALTH_CHECK_INTERVAL=15000`、`HEALTH_CHECK_TIMEOUT=5000`、`RECOVERY_THRESHOLD=3`、`STARTUP_CHECK_TIMEOUT=0`），另 1 个 `ADMIN_PASSWORD` 使用 `${VAR:-}`（空字符串默认），`ADMIN_TOKEN` 使用 `${VAR:?...}` 强校验。仓库根目录已有 `.env`（含 `ADMIN_TOKEN`、`ADMIN_PASSWORD`），但**没有 `.env.example` 文档化模板**。

### 待解决的问题

1. **yaml 冗余**：8 个变量全部硬编码在 `environment:` 块，新增/删除变量要同时改 yaml、config.ts、`.env`，三处对齐成本高。
2. **缺乏文档化**：除 yaml 顶部注释的两行 `openssl rand` 示例外，无完整的变量清单、说明、默认值参考。新成员上手成本高。
3. **加载方式隐式**：当前依赖 docker compose 自动加载 `<compose-file-dir>/.env` 到进程环境，行为不在 yaml 中显式声明，未来若更换加载路径或 env 文件名容易踩坑。

### 目标

- 引入显式 `env_file:` 机制，让容器从 `.env` 全量加载环境变量
- 精简 yaml `environment:` 块至仅 `ADMIN_TOKEN` 强校验
- 新建 `.env.example` 作为配置文档模板（与 `.env` 配套，提交到仓库）

### 升级路径（已有部署迁移）

现有用户的 `.env` 通常只含 `ADMIN_TOKEN` 和 `ADMIN_PASSWORD`（2 个变量）。方案实施后，容器内可注入的变量集从 yaml 白名单（8 个）变为 `.env` 全量。

**迁移步骤**：
1. 备份现有 `.env`：`cp .env .env.bak`
2. 按"实施步骤"修改 `.gitignore`、新建 `.env.example`、修改 `docker-compose.yml`
3. **合并而非追加** `.env` 与 `.env.example`（保留 `.env` 中已有值，仅追加 `.env.example` 中 `.env` 没有的键）：
   ```bash
   awk -F= '
     FNR==NR { if (/^[A-Z]/) seen[$1]=1; next }
     /^[A-Z]/ && ($1 in seen) { next }
     { print }
   ' .env .env.example >> .env
   ```
   **为何不能简单追加**：若直接 `cat .env.example >> .env`，`.env.example` 末尾的 `ADMIN_TOKEN=`（空）会**覆盖**现有 `.env` 中的真值，触发 yaml 强校验失败、容器启动失败。
4. `docker compose up -d` —— 缺失的 6 个变量（PORT/DB_PATH/HEALTH_CHECK_INTERVAL/TIMEOUT/RECOVERY_THRESHOLD/STARTUP_CHECK_TIMEOUT）将由 `config.ts` fallback 兜底
5. 启动成功后**无需**立即调整；如需自定义这些值，再编辑 `.env`

**行为兜底保障**：即使不补全 `.env`，`config.ts` 仍有默认值（PORT=8000、HEALTH_CHECK_INTERVAL=15000 等），启动不失败。这与改前行为等价。

---

## 方案设计

### 核心变更

| 维度 | 改前 | 改后 |
|------|------|------|
| 变量加载方式 | 依赖 compose 自动加载 `.env` 到进程环境 | yaml 显式声明 `env_file: - .env` |
| yaml `environment:` 块 | 8 个变量 + 4 处数字默认值 | 1 个变量（`ADMIN_TOKEN` 强校验） |
| 配置文档 | 仅 yaml 顶部 2 行示例 | `.env.example` 完整模板（带注释 + 默认值） |
| 默认值归宿 | yaml `${VAR:-default}` | `.env.example` + `config.ts` fallback 兜底 |

### 设计决策

| 决策 | 选择 | 理由 |
|------|------|------|
| 加载方式 | 显式 `env_file: - .env` | 行为可预测；文件不存在时启动失败而非静默 |
| ADMIN_TOKEN 校验位置 | 保留 yaml `${VAR:?...}` 强校验 | compose 阶段就拦截，比容器启动后才报更早 |
| 默认值归宿 | 全部在 `.env.example` 给出 | 单一真相源；运行时由 `config.ts` fallback 兜底 |
| ports 块 | 不变 | `${PORT:-8000}` 是主机端口映射，env_file 不涉及 |
| `.env.example` 提交策略 | 提交到仓库 | 文档化模板必须可发现；不含真值无安全风险 |

### 行为边界

| 场景 | 改前 | 改后 |
|------|------|------|
| `.env` 里有 yaml 未列的变量 X | 容器**拿不到** X | 容器**能拿到** X |
| `.env` 里有 yaml 已列的变量 | 容器拿到 yaml 列出的值 | 容器拿到 .env 的值（等价） |
| yaml 强校验 `ADMIN_TOKEN` 缺失 | compose 阶段报错 | 行为不变（保留 yaml 强校验） |
| `ADMIN_TOKEN=` 空字符串 | compose `?:` 触发报错 | 行为不变 |
| 容器内可见的变量集 | yaml 白名单（8 个） | `.env` 全集（可能 > 8） |

**关键变化**：改前 yaml 是"白名单"——只有 yaml 显式列出的变量才会进入容器。改后 `env_file` 是"全量注入"——`.env` 里所有变量都会进入容器。

当前 `.env` 包含的变量集 ⊆ 改前 yaml 白名单，所以**行为等价**。但若未来有人向 `.env` 添加新变量而未同步更新 yaml 或 `config.ts`，改后会**自动生效**，改前会被静默忽略。这是**宽容度上升、控制度下降**的权衡。

**注意**：改后**无法**通过 yaml 控制"哪些变量禁止进入容器"。如未来需要此能力，可改用 `env_file` + 显式 `environment:` 双重控制，或迁移到 secrets 管理。

### 不变的部分

- `config.ts` 启动校验逻辑（`process.exit(1)`）
- `config.ts` 默认值 fallback
- `volumes: llm-proxy-data` / `restart: unless-stopped` / `version: "3.8"`
- `ADMIN_PASSWORD` 留空行为（token-only 认证模式）
- `HEALTH_CHECK_TIMEOUT < HEALTH_CHECK_INTERVAL` 业务约束

---

## 风险评估

| 风险 | 等级 | 缓解措施 |
|------|------|----------|
| `.env` 误提交（含真值 token） | 中 | `.gitignore` 已含 `.env` 和 `.env*`；方案修订再加 `!.env.example` 例外，避免误伤模板；CI 可加 pre-commit hook 二次防御 |
| 行为边界变化（白名单 → 全量） | 低 | 当前 `.env` 变量集 ⊆ yaml 白名单，等价；详见"行为边界"小节 |
| `ADMIN_TOKEN=` 空值启动失败 | 低（预期行为） | `.env.example` 注释明确"留空会失败"；`config.ts` 也有 `process.exit(1)` 兜底 |
| docker compose v1 / v2 行为差异 | 低 | 方案命令使用 v2 语法（`docker compose`，无连字符）；项目环境应统一 v2 |
| `.env` 文件不存在导致启动失败 | 低（预期行为） | `env_file: - .env` 找不到会报错；这是显式行为，比静默回退更可预测 |
| 强校验测试副作用（步骤 3.4） | 低 | 测试中临时 mv 文件，操作可见；若中断需手动 `mv .env.bak .env` 恢复 |

### 兼容性

- **运行时**：行为等价，容器环境变量集不变
- **部署流程**：原 `docker compose up` 不变；新增 `.env.example` 不影响
- **开发者**：新增变量现在只改 `.env.example` + `config.ts`，不再改 yaml
- **回滚**：单 commit revert，行为回到改前

### 版本要求

- docker compose **v2.0+**（命令 `docker compose`，非 `docker-compose`）
- 旧 v1 用户升级后再实施本方案

---

## 实施步骤

### 步骤 0：修改 `.gitignore`

**路径**：`<repo-root>/.gitignore`（修改）

**改动**：定位 `.env*` 规则行（用 `grep -n '^\.env\*' .gitignore`），在其后新增 `!.env.example` 例外规则：

```gitignore
# dotenv environment variables file
.env*
!.env.example
```

**理由**：当前 `.gitignore` 中 `.env*` glob 会同时匹配 `.env.example`，导致新建的模板文件被忽略、无法提交。`!.env.example` 是 gitignore 的"否定规则"，优先级高于前面的 `.env*`，恢复对模板的跟踪。

### 步骤 1：新建 `.env.example`

**路径**：`<repo-root>/.env.example`（新建文件）

**完整内容**：

```bash
# Upstream Cluster — Environment variables template
# Copy this file to .env and fill in real values.
# .env is git-ignored; .env.example is committed.
#
# Important: leave no value blank in the actual .env unless the comment
# explicitly says "leave empty". The ADMIN_TOKEN check rejects empty
# values at compose time (via the ${VAR:?...} syntax in docker-compose.yml).

# ── Admin credentials (required) ─────────────────────────
# ADMIN_TOKEN: used for Bearer auth on admin API and pages.
# MUST be set to a non-empty value. Leave empty → compose fails to start.
# Generate with: openssl rand -hex 32
ADMIN_TOKEN=
# ADMIN_PASSWORD: used for login page. Leave empty for token-only auth.
# Generate with: openssl rand -hex 32 (or leave empty)
ADMIN_PASSWORD=

# ── Server ───────────────────────────────────────────────
# PORT: port the proxy listens on inside the container.
# Must be ≤ 65535.
PORT=8000

# ── Database ─────────────────────────────────────────────
# DB_PATH: SQLite file path inside the container.
DB_PATH=/data/upstream.db

# ── Health check (milliseconds) ──────────────────────────
# HEALTH_CHECK_INTERVAL: how often to ping upstream APIs.
# Must be ≥ 1000. Typical range: 5000–60000.
HEALTH_CHECK_INTERVAL=15000
# HEALTH_CHECK_TIMEOUT: per-request timeout.
# Must be ≥ 100 AND strictly less than HEALTH_CHECK_INTERVAL.
HEALTH_CHECK_TIMEOUT=5000

# ── Recovery ─────────────────────────────────────────────
# RECOVERY_THRESHOLD: consecutive successful checks before marking up.
# Must be ≥ 1.
RECOVERY_THRESHOLD=3
# STARTUP_CHECK_TIMEOUT: skip initial health checks for this many ms
# after boot. 0 = disabled. Useful to avoid false-down during slow
# upstream warm-up. Must be ≥ 0.
STARTUP_CHECK_TIMEOUT=0
```

### 步骤 2：修改 `docker-compose.yml`

**路径**：`<repo-root>/docker-compose.yml`（修改）

**改动 2.1**：在 `services.llm-proxy` 块、`ports:` 之后插入 `env_file`：

```yaml
    env_file:
      - .env
```

**改动 2.2**：精简 `environment:` 块，仅保留 `ADMIN_TOKEN` 强校验：

```yaml
    environment:
      ADMIN_TOKEN: "${ADMIN_TOKEN:?Set ADMIN_TOKEN in .env}"
```

**改动 2.3**：更新顶部注释，删除旧的 2 行示例：

改前：
```
# Example .env:
#   ADMIN_TOKEN=$(openssl rand -hex 32)
#   ADMIN_PASSWORD=$(openssl rand -hex 32)
```

改后：
```
# Environment variables are loaded from .env. See .env.example for the
# full list of supported variables and their defaults.
# Copy .env.example to .env and fill in real values.
```

**不变项**：`version: "3.8"` / `build: .` / `volumes:` / `restart:` / `ports:`

### 步骤 3：本地验证

**步骤 3.1：解析检查**

```bash
docker compose config
```

预期：输出解析后的 yaml，所有变量值已正确替换，无错误。

**步骤 3.2：启动并验证环境变量注入**

```bash
docker compose up -d
docker compose exec llm-proxy \
  printenv | grep -E '^(PORT|DB_PATH|HEALTH_CHECK|RECOVERY|STARTUP|ADMIN)'
```

预期：输出 8 个变量，值与 `.env` 一致。

**注**：使用 `docker compose exec llm-proxy` 而非 `docker exec <容器名>`——前者通过服务名定位，不依赖项目目录名作为容器名前缀，跨环境一致。

**步骤 3.3：健康检查**

```bash
curl -sf http://localhost:8000/health
```

预期：返回 `{"status":"ok"}` 或类似成功响应。

**步骤 3.4：强校验测试（缺失 + 空值两种 case）**

```bash
docker compose down

# Case A: 变量缺失（删除整行）
mv .env .env.bak
echo "PORT=8000" > .env
docker compose up -d   # 应立即报错

# Case B: 变量为空字符串（保留行但值为空）
mv .env.bak .env
# 跨平台写法（macOS + Linux）：用 awk 而非 sed
awk '/^ADMIN_TOKEN=/{$0="ADMIN_TOKEN="}1' .env > .env.tmp && mv .env.tmp .env
docker compose up -d   # 应立即报错
mv .env.bak .env
```

**为何不用 sed**：BSD sed（macOS 默认）需 `sed -i ''`，GNU sed（Linux）需 `sed -i`，`-i.bak` 行为差异显著。`awk` 写法跨平台一致。

预期：两种 case 均在 compose 阶段立即报错 `Set ADMIN_TOKEN in .env`，容器不启动。

### 步骤 4：提交

**提交策略**：本次改动合并为单个 commit（1 新建 + 2 修改：`.env.example`、`.gitignore`、`docker-compose.yml`），直接 push 到 `main`，无需 PR。

**建议 commit message**（遵循 Conventional Commits）：

```
chore(config): 精简 docker-compose 配置 + 新增 .env.example

- .gitignore: 加 !.env.example 例外，避免 .env* glob 误伤模板
- 新建 .env.example: 文档化全部 8 个环境变量（含业务约束）
- docker-compose.yml: 改用 env_file 全量注入，environment 块仅保留
  ADMIN_TOKEN 强校验；行为等价，简化变量管理
```

---

## 验证标准

### 配置层

- `docker compose config` 无错误输出
- `docker compose config` 输出中 `ADMIN_TOKEN` 已正确替换
- 删除 `.env` 中 `ADMIN_TOKEN` 后 `docker compose up` 立即报错

### 运行时

- 容器启动后 `printenv` 输出 8 个变量，值与 `.env` 一致
- `/health` 端点正常响应
- 管理 API Bearer 认证正常（正确 token 返回 200，错误返回 401）

### 配置管理

- `.env.example` 在仓库根目录存在，包含全部 8 个变量
- `.env` 仍在 `.gitignore` 中（`.env` 规则 + `.env*` 规则覆盖）
- `.gitignore` 末尾追加 `!.env.example` 例外规则，模板可被 git 跟踪
- `git check-ignore .env.example; echo $?` 输出 `exit: 1`（退出码 1 = 无忽略规则匹配，即不被忽略）
- `git check-ignore -v .env` 命中 `.gitignore:548:.env*` 规则（即被忽略）

---

## 回滚方案

### 单 commit 回滚

本次改动合并为单个 commit（1 新建 + 1 修改）：

```bash
git revert <commit-sha>
git push origin main
```

### 不破坏运行时

- `volumes: llm-proxy-data` 不变 → SQLite 数据保留
- `config.ts` 不变 → 程序行为完全不变
- 回滚后行为与改动前等价

### 紧急绕过

如 commit 引入问题但不便 revert，可临时恢复 yaml `environment:` 块（参考 git 历史中原版）。

---

## 修订记录

### 2026-06-28 — v5（实施发现修订）

按 /build 实施阶段静态检查发现 v4 文档自身有 2 类数字/描述错误，全部修正：

- **数字错误**：v4 文档 7 处"7 个"应为"8 个"（实际变量数：PORT、DB_PATH、ADMIN_TOKEN、ADMIN_PASSWORD、HEALTH_CHECK_INTERVAL、HEALTH_CHECK_TIMEOUT、RECOVERY_THRESHOLD、STARTUP_CHECK_TIMEOUT）。修正位置：
  - § 当前状态（"8 个环境变量"）
  - § 待解决问题（"8 个变量全部硬编码"）
  - § 核心变更表（"8 个变量 + 4 处数字默认值"）
  - § 行为边界表（"yaml 白名单（8 个）" / "`.env` 全集（可能 > 8）"）
  - § 升级路径（"yaml 白名单（8 个）"）
  - § 步骤 3.2 预期（"输出 8 个变量"）
  - § 验证标准 printenv（"输出 8 个变量"）
  - § 验证标准配置管理（"包含全部 8 个变量"）
  - § 步骤 4 commit message（"文档化全部 8 个环境变量"）
- **描述错误**：§ 验证标准中 .gitignore 判断方法的退出码语义补全——`git check-ignore .env.example; echo $?` 输出 `exit: 1`，明确为"无忽略规则匹配 = 不被忽略"。

注：v4 升级路径"缺失的 6 个变量"——指**非认证**的 6 个（PORT、DB_PATH、HEALTH_CHECK_×2、RECOVERY、STARTUP），**这个数字原本就是对的**，本轮未改。

### 2026-06-28 — v4（复审修订二）

按 /vet 复审 3 项审查结果全部修订：

- **V3-2 升级路径陷阱（关键）**：原"追加 .env.example 到 .env 末尾"会导致 .env.example 中空的 `ADMIN_TOKEN=` 覆盖现有真值，触发 yaml 强校验失败、容器启动失败。改为 **"合并而非追加"**——用 awk 跨平台写法：保留 `.env` 中已有键的值，仅追加 `.env.example` 中 `.env` 没有的键，并加"为何不能简单追加"说明。
- **V3-1 数字错误**：升级路径"5 个变量"→ "6 个变量"（PORT/DB_PATH/HEALTH_CHECK_INTERVAL/TIMEOUT/RECOVERY_THRESHOLD/STARTUP_CHECK_TIMEOUT）。
- **V3-3 commit message scope 不准确**：`chore(ci)` → `chore(config)`。改动是配置文件而非 CI 流水线，scope 应为 `config`。

### 2026-06-28 — v3（复审修订）

按 /vet 复审 6 项审查结果全部修订：

- **P-1 升级路径**：新增"升级路径（已有部署迁移）"小节——已有 `.env` 持有者追加 `.env.example` 内容即可，缺失变量由 `config.ts` fallback 兜底。
- **P-2 commit message**：新增"步骤 4：提交"——给出 Conventional Commits 格式的 commit message 模板。
- **A-1 容器名硬编码**：步骤 3.2 改用 `docker compose exec llm-proxy` 替代 `docker exec <容器名>`，不依赖项目目录名。
- **A-2 行号硬编码**：步骤 0 改用 `grep -n '^\.env\*' .gitignore` 定位，移除"第 548 行"硬编码。
- **A-3 sed 跨平台**：步骤 3.4 Case B 改用 `awk` 跨平台写法（macOS + Linux 一致），并加"为何不用 sed"说明。
- **C-1/C-2 一致性**：通过，无需改动。

### 2026-06-28 — v2（初审修订）

- **必修 #1**：补 `.gitignore` 加 `!.env.example` 例外规则——方案原未识别 `.env*` glob 会误伤 `.env.example`，导致模板无法提交。新增"步骤 0：修改 .gitignore"。
- **建议 #2**：新增"行为边界"小节，明确"白名单 → 全量注入"的权衡（`.env` 里未在 yaml 列的变量改前容器拿不到、改后能拿到）。
- **建议 #3**：步骤 3.4 强校验测试扩展为缺失 + 空值两种 case；`.env.example` 注释补"留空会失败"说明。
- **建议 #4**：`.env.example` 各变量注释补 `config.ts` 业务约束（`≥ 1000` / `≥ 100` / `< INTERVAL` / `≥ 1` / `≤ 65535`）。
- **建议 #5**：新增"风险评估"章节（6 项风险 + 兼容性 + 版本要求）。
- **建议 #6**："当前状态"小节展开"4 处默认值"为具体变量名（HEALTH_CHECK_INTERVAL/TIMEOUT、RECOVERY_THRESHOLD、STARTUP_CHECK_TIMEOUT）。
- **配套调整**：验证标准"配置管理"小节更新 `.env.example` 不被忽略的判断方法。

### 2026-06-28 — v1

- 初稿完成。
