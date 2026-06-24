# 项目级 AGENTS.md — upstream-cluster

本文件**自包含**完整的工程规范，不依赖任何外部全局配置。这样在不同的 IDE、机器、编写者处都能一致地对 agent 进行约束。

---

## 交互要求

- 思考过程全程必须使用中文，包括需求分析、逻辑拆解、方案选择等所有推理环节
- 最终输出内容必须全部使用中文，除代码语法本身和英文关键词以外

---

## 核心原则 (Karpathy)

**权衡：** 这些指南倾向于谨慎而非速度。对于简单任务，可自行判断使用。

### 1. 先思考再编码 (Think Before Coding)
**不要预设。不要隐藏困惑。呈现权衡。**

- 明确陈述你的假设。如果不确定，就问。
- 如果存在多种解释，全部列出——不要默默选择其一。
- 如果有更简单的方法，就说出来。在必要时提出反对。
- 如果某件事不清楚，停下来。说出困惑所在。然后提问。

### 2. 简洁优先 (Simplicity First)
**解决问题的最小代码量。不写任何推测性代码。**

- 不实现超出需求的特性。
- 不为只用一次的代码创建抽象。
- 不添加未经要求的"灵活性"或"可配置性"。
- 不为不可能发生的场景做错误处理。
- 如果你写了 200 行而它本可以用 50 行完成，重写它。

### 3. 精准变更 (Surgical Changes)
**只改动必须改的。只清理你自己造成的混乱。**

- 未明确要求时，不修改、不删除、不创建任何已有项目文件
- 先确认意图再动手，尤其是涉及多文件变更时
- 不要"优化"相邻的代码、注释或格式。
- 不要重构没有问题的代码。
- 遵循已有风格，即使你自己的写法不同。
- 如果你注意到不相关的死代码，提出来——但不要删除它。
- 删除你的改动导致的未使用的导入/变量/函数。

### 4. 目标驱动执行 (Goal-Driven Execution)
**定义成功标准。迭代直至验证通过。**

- "添加验证" → "通过测试验证已有实现的正确性"
- "修复缺陷" → "编写测试复现问题，验证修复"
- "重构 X" → "确保重构后测试仍然通过"

对于多步骤任务，简要列出计划：
```
1. [步骤] → 验证：[检查项]
2. [步骤] → 验证：[检查项]
3. [步骤] → 验证：[检查项]
```

---

## 共通规范

**包管理器**
- NodeJS: `bun` 首选，`npm` 备选
- Python: `uv` 首选，`pip` 备选
- Rust: `cargo`
- Go: `go mod`
- Java/Kotlin: `gradle` 首选，`maven` 备选

**代码风格**
- 文件/文件夹命名：`kebab-case`
- 类/组件命名：`PascalCase`
- 变量/函数命名：各语言自有风格（见下方）

**测试要求**
- 核心业务逻辑、公共工具函数、边界条件需附测试
- 简单逻辑不需要测试（枚举、Getter、无分支的转换）
- 不主动为已有代码补测试，除非改动涉及该逻辑
- 测试结构：AAA 模式 (Arrange-Act-Assert)，优先测试边界条件和错误场景

**错误处理**
- 使用自定义 Error 类，错误消息对用户友好、对开发者有调试信息
- 异步错误必须用 `try/catch`，不在 catch 中静默吞掉错误

**安全规范**
- 不硬编码密钥，使用环境变量
- 用户输入必须验证，SQL 使用参数化查询
- 依赖包保持更新：
  - 安全漏洞补丁：立即升级
  - 次要版本升级：评估变更日志后升级
  - 主要版本升级：需评估 breaking changes，必要时创建迁移方案
  - 升级后运行测试验证

**Git Commit 规范**
- 使用 Conventional Commits 格式：`<type>(<scope>): <description>`
- **scope 推导规则**：
  - 从被提交的文件路径中推导出**一个**最相关的 scope（通常是模块名、目录名或组件名）
  - 不要罗列多个 scope，一个 commit 只写一个主要 scope
  - 如果改动涉及多个模块，选择影响范围最大的那个，或使用更上层的抽象名称
  - 如果改动是全局的（如根目录配置、跨模块重构），可以省略 scope 或使用 `core`/`global`
  - 示例：
    - `src/auth/login.ts` → `auth` 或 `login`
    - `src/components/ui/button.tsx` → `ui` 或 `button`
    - `src/utils/helpers.ts, src/utils/format.ts` → `utils`
    - `package.json, tsconfig.json` → 省略 scope 或 `config`
- 类型：
  - `feat` - 新功能
  - `fix` - Bug 修复
  - `enhance` - 增强现有功能（非新功能）
  - `docs` - 文档更新
  - `style` - 代码格式（不影响功能）
  - `refactor` - 重构
  - `test` - 测试相关
  - `chore` - 构建/工具/配置
- 描述使用**中文**、祈使句、现在时态、句尾无句号
- **Body 规则**：不列举 commit 中每一个文件的变更，body 只列出变更概要列表即可

**Commit 提交流程**

在生成 commit message 后，**必须先展示给用户确认**，不可直接执行 `git commit`。

流程：
1. Agent 根据 diff 生成符合规范的 commit message
2. 展示生成的 message，等待用户明确回应
3. 用户有三种选择：
   - **确认** → 执行 `git commit`
   - **重新生成** → 根据用户反馈修改 message 后重新展示
   - **取消** → 放弃本次 commit 操作

---

## NodeJS / TypeScript

**包管理器**: `bun` 首选，`npm` 备选

**代码风格**
- TypeScript 宽松模式
- ES Module 语法 (`import/export`)
- 异步代码使用 `async/await`
- 变量/函数命名：`camelCase`
- 优先使用 `const`，需要重新赋值时用 `let`

**类型定义规范**
- 定义数据结构时，优先使用 `type`（`type` 支持联合类型、映射类型、条件类型等更广泛的功能，且行为一致，不存在 declaration merging 的隐式副作用）
- **仅在需要 `interface` 独有特性时才使用 `interface`**：
  - 声明合并（Declaration Merging）：同一名称可多次声明自动合并
  - 类实现约定：`class Foo implements Bar`
- 引入类型时统一使用 `import type` 而非普通 `import`（避免运行时依赖，明确类型-only 导入，tree-shaking 更安全）
- 示例：
  ```typescript
  // ✓ 推荐
  type User = { id: string; name: string };
  import type { User } from './types';

  // ✗ 事后无法确定是类型还是值，易引起循环引用
  import { User } from './types';
  ```

**依赖管理**
- 添加依赖库时，必须检查该库对 TypeScript 的支持情况
- 优先选择内置 TypeScript 类型定义的库（即库自身包含 `.d.ts` 文件或声明文件）
- 如果库自身不包含类型定义，检查是否存在对应的 `@types/<package>` 包，有则添加到 `devDependencies`
- 无类型定义的库需谨慎评估，必要时手动声明类型（`declare module`）

**测试文件**: `*.test.ts`

---

## 文档规范

### 架构决策记录（docs/adr/）

重大技术选型、架构变更需记录 ADR，命名格式：

```
<序号>-<决策主题>.md
```

内容结构：
- 背景与问题
- 备选方案及权衡
- 决策结果与理由
- 后果（技术债、迁移成本等）

示例：
- `001-选择 Rust 作为后端语言.md`
- `002-数据库选型 PostgreSQL vs MySQL.md`

### 方案规范（docs/）

技术方案和设计文档存放在 `docs/` 目录，命名格式：

```
<序号>-<简短描述>.md
```

规则：
- 序号使用数字，从 1 开始递增（创建前必须通过 shell 命令确认当前实际最大编号，Unix: `ls docs/` / Windows: `dir docs\`，不可重复使用已有编号，禁止使用上下文中缓存的编号）
- 描述：中文，简短概括主题

方案文档应包含：
- 背景与目标
- 当前问题分析
- 设计方案（含架构图/流程图）
- 实施步骤
- 验证标准
- 回滚方案（如适用）

---

## 项目特定规则

### 项目状态

**新建空项目**。项目名暗示为"上游集群"相关，但当前无业务代码，业务领域待明确。

### 技术栈

- 运行时：bun
- 语言：TypeScript
- 入口：`index.ts`
- 包管理器：仅使用 `bun`，不要混用 npm/yarn/pnpm

### TypeScript 配置

`tsconfig.json` 启用：`strict`、`noFallthroughCasesInSwitch`、`noUncheckedIndexedAccess`、`noImplicitOverride`。

`noUnusedLocals` / `noUnusedParameters` 为 `false` —— 不强制消除未使用变量/参数，但应保持整洁。

### 待补充（业务明确后填充）

- 业务领域定义（上游集群具体做什么？代理/聚合/调度/...?）
- 源码目录结构（如 `src/` 划分）
- 测试约定（推荐 `bun:test`）
- Lint / Format 工具
- 任何依赖的外部服务或 API