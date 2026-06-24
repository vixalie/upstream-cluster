# 第三方许可 (Third-Party Licenses)

本项目使用以下第三方软件。它们的许可信息如下。

---

## 1. Bun

**许可类型：** MIT License

**用途：** JavaScript 运行时、内置 HTTP 服务器、SQLite 驱动

**版权信息：** Copyright (c) Jarred Sumner

**许可文本：**

```
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

**来源：** https://github.com/oven-sh/bun/blob/main/LICENSE.md

---

## 2. SQLite

**许可类型：** Public Domain（公有领域）

**用途：** 嵌入式数据库

**版权信息：** SQLite is in the Public Domain

**说明：**

SQLite 作者 D. Richard Hipp 将 SQLite 源代码无条件捐赠给公有领域。
任何人都可以出于任何目的自由使用、修改、分发、编译、出售或以其他方式
使用 SQLite 及其文档，无需承担任何形式的义务或承担任何责任。

完整的宣誓文本请参见 https://www.sqlite.org/copyright.html

**来源：** https://www.sqlite.org/copyright.html

---

## 3. Alpine.js

**许可类型：** MIT License

**用途：** 管理 UI 的客户端响应式框架

**版权信息：** Copyright (c) 2015-2024 Caleb Porzio and contributors

**许可文本：** 同 Bun 的 MIT 许可文本

**来源：** https://github.com/alpinejs/alpine/blob/main/LICENSE

---

## 4. HTMX

**许可类型：** BSD 2-Clause License（"Simplified BSD License" / FreeBSD License）

**用途：** 管理 UI 的客户端动态内容框架

**版权信息：** Copyright (c) 2020, Big Sky Software

**许可文本：**

```
Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice,
   this list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE
LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.
```

**来源：** https://github.com/bigskysoftware/htmx/blob/master/LICENSE

---

## 5. TypeScript

**许可类型：** Apache License 2.0

**用途：** TypeScript 编译器（仅开发期使用）

**版权信息：** Copyright (c) Microsoft Corporation

**许可文本：** 与本项目采用的 Apache 2.0 许可完全相同，详见 [LICENSE](./LICENSE)

**来源：** https://github.com/microsoft/TypeScript/blob/main/LICENSE.txt

---

## 6. OpenAI API 规范

**许可类型：** 公开 API 规范（非代码）

**用途：** 代理目标接口的协议规范

**说明：** 本项目实现了 OpenAI 兼容的 `/v1/chat/completions`、`/v1/embeddings`、
`/v1/models` 端点协议。OpenAI API 规范本身不构成可分发的软件作品，
因此本项目使用这些规范无需单独的许可证。

---

## 添加新依赖

当为本项目添加新的第三方依赖时，请按以下格式在本文档中追加条目：

```markdown
## N. <依赖名>

**许可类型：** <许可证名称>

**用途：** <本项目中使用该依赖的具体场景>

**版权信息：** Copyright (c) <年份> <作者>

**许可文本：**

<完整的许可文本或参见 URL>

**来源：** <仓库/项目主页 URL>
```

对于商业项目常用的几种许可类型，简要参考：

- **MIT：** 极简许可，允许几乎任何使用，要求保留版权声明
- **BSD-2-Clause / BSD-3-Clause：** 类似 MIT，增加不可用作者姓名背书条款
- **Apache 2.0：** 包含专利授权，贡献者明确放弃专利主张（本项目采用）
- **ISC：** 极简许可，与 BSD-2-Clause 几乎等同
- **MPL 2.0：** 文件级 copyleft，修改的文件需要共享，对其他文件影响小
- **LGPL：** 弱 copyleft，动态链接可闭源
- **GPL：** 强 copyleft，使用 GPL 依赖将要求整个项目 GPL
- **Public Domain / Unlicense / CC0：** 无任何限制
