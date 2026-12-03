# Open Artifact（`/artifacts`）分层集成接入 Crux 资料空间与团队协作流程技术评估与产品规划

> **文档性质**：内部技术评估与产品规划设计文档（仅规划设计，不修改现有业务源码；**`D1–D5` 关键决策已评审拍板定稿**）  
> **目标仓库**：`trellis-panel`（产品名：**Crux**）  
> **参考开源项目**：`https://github.com/JimLiu/open-artifact`（核实基线：`main` 分支，Commit `b371f010403371d521d7f924599088c4c4bc5600`，版本 `0.17.0`，许可 `Apache-2.0`）  
> **基线约定**：本文严格区分三类信息——**【已核实现状】**（直接来自两仓源码与官方规格的核实证据）、**【规划设计方案】**（面向后续实施的架构与流程设计）、**【已拍板决策】**（经产品与架构评审最终确定的边界选型，见 `§5.1`）。

---

## 1. 执行摘要与已核实现状基线

### 1.1 核心结论（结论先行）

**首选架构方向：采用“分层集成（Layered Integration）”将 `JimLiu/open-artifact` 接入 Crux 资料空间、对话工作台与团队协作流。**

1. **底层能力零重复造轮子**：直接复用 Open Artifact 现有的运行态守护进程（Daemon，`4800` 端口）、9 大内建产物类型（完整覆盖 `docs` 文档、`slides` 演示文稿、`whiteboard` 白板、`design` 网页/UI 设计等）、三方嵌入式外壳协议（Shell `/a/<id>` 的 `frame`/`view` 模式）、客户端多格式导出引擎（`@open-artifact/export-kit` + WASM）、五通道批注唤醒循环（`WakeRouter`）及 `@open-artifact/harness-kit` 协议。
2. **上层控制权由 Crux 原生掌握**：由 Crux 桌面端与 `packages/team-service` 承接**对话自然语言意图识别**（无需手打斜杠命令即可路由产品/UI 需求）、**V2 多引擎执行器适配**（打通 `pi`/`codex`/`claude`/`opencode`/`acp` 产物事件断层）、**资料空间统一索引与 UI 宿主**（`CreationWorkspace` 与 `ConversationRightPanel`）、**团队权限与不可变版本协作流**（`CreationRecord` 索引 + `transitionTask` 11 阶段工作流 + `outputReview`），以及**本机私有隔离与自托管服务器多租户治理**（补齐 Open Artifact `host` 未使用的 `workspace_id`）。
3. **关键约束前置透明**：Open Artifact 原生默认命令为 `/open-artifact`（需通过 `createHarness({ commands: ['artifacts'] })` 映射为 `/artifacts`）；其自托管站点（`packages/host`）**绝不运行浏览器（无 Chromium）**，且 `artifacts.workspace_id` 字段当前未使用；Crux 现有 `CreationRecord` 存在 `256 KiB` 单文本上限且 `PiConversationDriver` V2 驱动会丢弃工具与设计产出事件——上述缺口均需在分层边界中显式设计解法，而非隐含假设“开箱即用”。

---

### 1.2 已核实现状基线：`JimLiu/open-artifact`（`v0.17.0`）

> 源码核实基线：`JimLiu/open-artifact` @ `b371f010403371d521d7f924599088c4c4bc5600`（Apache-2.0，Node `>=22.18` ESM + TypeScript `5.9.3` + React `19.2.4` + Rust 2024 WASM 6 crates）。

| 能力域 | 【已核实具备】的能力与真实实现 | 【已核实缺失 / 明确限制】 |
|---|---|---|
| **运行态与注册表** | • `packages/daemon/src/daemon.ts`：单机单实例守护进程，默认端口 `4800`（`DEFAULT_SETTINGS.serverPort = 4800`，`packages/protocol/src/settings.ts:188-202`），空闲 30 分钟退出（`OPEN_ARTIFACT_IDLE_MS`, `daemon.ts:540`）。<br>• `packages/daemon/src/types.ts:458-518`：5 层 `TypeRegistry`（`project > user > extra > installed > builtin`）。<br>• `packages/type-server/src/server.ts` & `packages/server-sdk/src/frame/`：按需拉起内建编辑器（空闲 15 分钟退出，`PAGE_IDLE_MS`, `daemon.ts:160`）与 `frame-host` 沙箱。 | • `installed` 层（`<home>/types/`）禁止覆盖 `BUILTIN_TYPE_IDS` 且禁配 `entry.start`。<br>• 桌面客户端打包链路（`apps/desktop/scripts/package.ts`）当前仅支持 macOS arm64，无现成 Windows 安装包，但 Node CLI/Daemon/Host 源码已兼容 Windows 路径。 |
| **产物类型矩阵** | • 9 大内建类型（`packages/protocol/src/type-authoring.ts:24`）：`design`, `design-system`, `whiteboard`, `slides`, `data`, `sheets`, `docs`, `motion`, `page`。<br>• 自定义类型（`new-type` / `.oatype`）打包与发布（`packages/daemon/src/type-packages.ts`）。 | • `page` 能力受 `.artifact.json` 白名单限制；`data` 的本地 MCP 连接器查询（`_api/mcp/*`）仅支持本机运行。 |
| **预览、批注与导出** | • 热更新：`fs.watch` + 150ms 防抖 + `_api/events`（WS/SSE）+ Shell `files_changed` 1000ms HMR 热更新（`type-server/src/server.ts:927-964`, `shell/src/shell/bridge.ts:247-256`）。<br>• 批注唤醒：`comments.json` + `AskPane`（`userText` + `selectionSnapshot` ≤4096B）经 `WakeRouter` 5 通道回传，含 1500ms 合并与 20/min 限流（`packages/protocol/src/wake.ts:92-237`）。<br>• 导出：客户端 `@open-artifact/export-kit` + `wasm-export` + `type-server/src/docs/transfer.ts`（支持 `.md`/`.docx`/`.pdf`/`.pptx`/`.xlsx`/`.png`/`.mp4`/`.zip` 等）。 | • **自托管站点（`packages/host` 与 `host-cloudflare`）绝不运行浏览器**（`packages/host/README.md:479-492`），不提供服务端截图/PDF/视频渲染。<br>• 协作者评论 `from.kind='collaborator'` 附防注入提示，禁止直通执行。 |
| **Harness 与命令** | • `@open-artifact/harness-kit`（WS `/__harness`、HTTP 长轮询 `POLL_ROUTES`）与 `open-artifact harness --stdio`（L0–L4 分级接入，`packages/protocol/src/harness.ts`）。<br>• Shell 三协议：`chrome`、`cap_*`（12+2 项能力）与 `host`（`frame` iframe / `view` WebView 模式，`packages/protocol/src/shell.ts:1-651`）。<br>• `agentPrompt`（`packages/protocol/src/prompt.ts`）与本地确定性打分 `Artifact {action:"quickstart", intent}`（`packages/daemon/src/tools.ts:711-714`）。 | • **原生默认命令为 `/open-artifact`**（`SKILL_COMMAND = 'open-artifact'`, `packages/protocol/src/skill.ts:21`），**非 `/artifacts`**（需由 `createHarness({ commands: ['artifacts'] })` 动态重命名）。<br>• `packages/daemon/harnesses/*.json` 含 10 个 Profile，**无 `opencode` 或 `acp` 原生 Profile**。 |
| **自托管与插件** | • `packages/host`（Node + `node:sqlite`, 上传限 100 MiB）与 `packages/host-cloudflare`（D1 + DO, 上传限 32 MiB），双源隔离（`OA_APP_ORIGIN` vs `OA_CONTENT_ORIGIN`）。<br>• `remote add` + `publish` 双向同步（冲突时站点胜出，留存 `_agent/conflicts/`）。<br>• `packages/host-plugin/src/contract.ts` v1 插件契约（`auth.*`, `authz.*`, `guard`, `wake.deliver`, `on.*`, `routes`, `ui`）。 | • **`host` 库表中 `artifacts.workspace_id` 字段当前未使用**（`packages/host/src/core/catalog/schema.ts`），无原生多租户团队空间、无研发任务流转与不可变评审状态机。 |

---

### 1.3 已核实现状基线：Crux（`d:\my_demo\trellis-panel`）

> 源码核实基线：Electron `^44.4.3` + React `^18.3.1` + TypeScript `^5.7.2` + `node:sqlite` + Fastify（`packages/team-service`）。

1. **资料空间与导航壳层（已核实具备）**：
   - 一级导航在 `src/renderer/src/my/navigation.ts:10, 74-82` 定义 `工作台 (crux)` / `对话 (chat)` / `资料空间 (knowledge)`。
   - `KnowledgePage`（`src/renderer/src/pages/Knowledge.tsx:101-143`）与工作台镜像入口 `WorkspaceNavigation.tsx:454-464`（受 `enabledModules.docs` 控制，`src/shared/crux-schema.ts:19`）均汇聚至 `SpaceKnowledgeHub`（`src/renderer/src/knowledge/SpaceKnowledgeHub.tsx:19-167`）与 `CreationWorkspace`（`src/renderer/src/creations/CreationWorkspace.tsx:349`），覆盖「空间文档库」「我的文档与产物」「企业知识库（WeKnora）」「当前/本机目录资料（5 库检索）」及「项目规范（`SpecPage`）」。
2. **现有“文档与产物”生态现状（已核实能力与缺口）**：
   - **`CreationRecord`（`src/shared/creations.ts:3-130`）**：仅支持 `kind: 'document' | 'prototype'`（Markdown/文本或单页 HTML），**正文硬上限 `CREATION_MAX_BODY_BYTES = 256 * 1024`（256 KiB）**，无富文本 WYSIWYG（所见即所得）编辑器与多文件资源包。
   - **`ConversationRequirements`（`src/main/services/private-conversations/requirements.ts:81+`）**：私有会话内的需求文档起草/AI 选区润色，用于转交 Trellis 任务。
   - **`DesignWorkspace`（`src/renderer/src/designs/DesignWorkspace.tsx:33`）**：多页自包含 HTML 设计画布（上限 8 页、单页 128 KiB、总计 512 KiB，禁外链/iframe，`src/shared/design-generation.ts:6-9`），**强绑定 Pi 引擎**（`src/main/services/design-workspace/service.ts:134` 跳过非 `'pi'` 会话），未接入 `ConversationRightPanel`（`src/renderer/src/conversation-workbench/ConversationRightPanel.tsx:18-27` 无设计/产物面板），且只支持本机，需手动点击「整理为可发布产物」转为受 256 KiB 限制的 `Creation`（`DesignWorkspace.tsx:135-142`）。
   - **`WhiteboardV2`（`src/shared/creation-whiteboard-v2.ts:5-13`）**：基于 `@xyflow/react` 的文本卡片连线图（限 64 节点/128 连线），契约层硬编码 `scope: 'local'`、`teamSharing: false`、`taskAdoption: false`。
   - **空壳入口与未挂载预览**：`DesignNewTypes`（`src/renderer/src/designs/DesignLibrary.tsx:54-100`）展示 `slides`（幻灯片）与 `chart`（图表）卡片，但 `CreationWorkspace.tsx:587-588` 均退化打开通用 `CreateCreationDialog`；`ConversationDocxPreview.tsx` / `ConversationPdfPreview.tsx` / `ConversationTablePreview.tsx` / `ConversationImagePreview.tsx` 处于未挂载状态。
3. **AI 执行引擎（V2 `ConversationRuntime`）与意图触发断层（已核实）**：
   - `ConversationRuntime`（`src/main/daemon/runtime/conversation.ts:136`）已注册 `codex`、`claude`、`opencode`、`pi` 及动态 `RegisteredAcpDriver`（`src/main/services/conversation/providers/registry.ts:271-278`）。
   - **关键断层 1（事件丢弃）**：产物工具 `design_open` 与 `preview_web` 仅注册在 Pi Worker（`src/main/services/pi/engine.ts:489, 503-504`）；而在 V2 内核下，`PiConversationDriver.run()`（`src/main/services/conversation/providers/pi/driver.ts:423-428`）**仅消费 `text_delta`（排除 `thought`），直接丢弃 `tool_call`、`meta.piWebPreview` 与 `meta.designOutput`**；同时 `ConversationRuntime.applyWorkItem`（`conversation.ts:1967-1971`）仅在 `event.turnIdSource !== 'host'` 时才接纳 `work-item`。
   - **关键断层 2（多引擎缺失）**：`ClaudeDriver`（`ClaudeAdapterV2.ts:308-312` 设置 `tools: []`、`mcpServers: {}`）与 `OpenCodeDriver`（`opencode/adapter.ts:26, 104-105` 使用 `denyAll`）当前均为纯文本对话模式；`CodexDriver`（`codex/driver.ts:279-393`）与 `RegisteredAcpDriver` 未挂载产物工具。
   - **关键断层 3（无自然语言意图路由）**：`detectComposerTrigger`（`src/renderer/src/conversation-workbench/useComposerMenuItems.ts:28-43`）仅识别行首 `/`、`@`、`$` 前缀符号（内置仅 `/model`、`/side`、`/btw` 及 `/skill:<name>`），前端与守护进程均无自然语言意图分类器。
4. **团队协作与自托管服务端（已核实具备）**：
   - `CreationCommand` & `creations-domain.ts:69-132` 已具备 `create -> saveDraft -> publish (R1..Rn) -> annotate/reply -> disposition (confirmed + finalRule) -> adoptForTask` 闭环。
   - `transitionTask`（`src/shared/crux-domain/transition-task.ts`）具备 11 阶段工作流（含 `design_ready -> designing -> design_review -> dev_ready ...`）、`cruxTaskOutputReviewSchema`（`src/shared/crux-schema.ts:86-108`）及 `executionCreationRefSchema`（`src/shared/team-execution-artifacts.ts:12-13`）。
   - `packages/team-service`（Fastify + `node:sqlite` `TEAM_SCHEMA_VERSION = 25`，端口 `5441`，`local | intranet` 模式，scrypt/OIDC + `Bearer td_...` 设备配对，CAS 乐观锁，单项目 `MAX_PROJECT_BYTES = 128 MiB`）与 `packages/team-web`（无 AI 对话与画布，无匿名公网分享）。

---

## 2. R1 — 分层集成架构与 `/artifacts` 核心能力规划

### 2.1 三种集成路线对比与选型结论

| 评估维度 | **方案一：分层集成（首选推荐）** | 方案二：纯插件式集成（Pure Plugin / MCP Only） | 方案三：全量源码直接集成（Monorepo Fork / Inline） |
|---|---|---|---|
| **核心思路** | 底层以包依赖/子进程形式复用 Open Artifact Daemon + TypeServer + Shell + `harness-kit` + WASM/Export；上层由 Crux 原生负责意图识别、V2 多引擎桥接、资料空间索引、团队权限与任务流 | 仅把 Open Artifact 作为外部 MCP Server 或 CLI 插件挂载，通过外链打开其独立浏览器页面 | 将 Open Artifact 42 个包与 6 个 Rust Crate 全部拷入 `trellis-panel` 源码树并改写为内部模块 |
| **底层复用度（不造轮子）** | **高**：完整继承 9 大内建类型、热更新、批注唤醒、客户端导出与 `.oatype` 生态 | **高**：直接用外部二进制 | **低**：虽拥有源码，但需要自维护 Rust/WASM 编译与全套编辑器依赖（React 19 vs Crux React 18） |
| **UI 与资料空间融合度** | **高**：通过 Shell `frame`/`view` 嵌入 `ConversationRightPanel` 与 `CreationWorkspace`，遵循 Crux 导航与 ReturnContext | **低**：跳出独立浏览器窗口，与 Crux 对话工作台、任务采纳和团队空间体验割裂 | **极高**：但成本极大 |
| **技术栈隔离与依赖冲突** | **极优**：Open Artifact 使用 **React 19 + Tailwind v4 + Node 22**，运行于独立 Daemon/TypeServer/iframe；Crux 宿主使用 **Electron 44 + React 18 + Tailwind v3**，两者**物理进程与 DOM 沙箱完全隔离** | **优**：外部独立进程 | **极差（高风险）**：React 18 与 React 19、Tailwind v3 与 v4、ESM/Vite 构建链直接冲突 |
| **团队权限与协作流适配** | **高**：Crux 上层通过 `workspaceFoldersOnly`、`session.may` 与 `host-plugin` v1 注入 Crux RBAC、不可变发布与任务采纳 | **低**：难以拦截 `unowned` 产物归属、跨空间权限及固定修订版本锁定 | **高**：可直接改表结构，但彻底失去上游迭代同步能力 |
| **维护升级与长期演进成本** | **低-中**：仅维护桥接适配器与 `host-plugin`，可平滑升级 `@open-artifact/*` 上游版本 | **低**：但无法满足产品深度协作需求 | **极高**：陷入长期分叉维护泥潭 |

> **选型结论**：由于 Open Artifact 前端编辑器基于 **React 19 + Tailwind v4 + 6 个 Rust WASM Crate**，而 Crux 客户端基于 **Electron 44 + React 18 + Tailwind v3**，**分层集成**是唯一同时满足“**零底层重造**、**避开 React 18/19 依赖冲突**、**完整融入 Crux 对话与团队协作流**”的工程最优解。

---

### 2.2 分层边界架构图与职责矩阵（规划设计方案）

```text
+=======================================================================================+
|                     上层：Crux 原生业务与协作控制层（d:\my_demo\trellis-panel）            |
|---------------------------------------------------------------------------------------|
|  1. 对话与意图层：自然语言意图路由（产品/UI/普通对话预分诊） + `/artifacts` 斜杠命令映射  |
|  2. 执行引擎桥接：V2 ConversationRuntime 适配器（Pi/Codex/Claude/OpenCode/ACP 统一挂载） |
|  3. 桌面 UI 宿主：ConversationRightPanel（新增 artifact 标签面）+ CreationWorkspace 挂载  |
|  4. 资料空间索引：ArtifactIndex + ArtifactBundleRef（衔接 256 KiB CreationRecord 与多文件包）|
|  5. 团队治理与流转：CruxRole/TeamRole RBAC、Revision R1..Rn、ReviewPanel 联动、adoptForTask |
|  6. 自托管服务端编排：packages/team-service + Open Artifact host-plugin v1（多租户空间隔离） |
+=======================================================================================+
                   ||  @open-artifact/harness-kit (WS /__harness | --stdio)
                   ||  Shell Host 协议 (frame postMessage / view embed_url?oa_view=)
                   ||  Artifact Bundle 读写契约 & WakeRouter 回调
                   \/
+=======================================================================================+
|                    底层：Open Artifact 原生运行态复用层（零重造轮子）                     |
|---------------------------------------------------------------------------------------|
|  1. Daemon（127.0.0.1:4800）：单机守护、WorkspaceDirectory 沙箱、settings 优先级解析     |
|  2. TypeRegistry（5 层注册表）+ TypeServer（按需子进程）+ frame-host（静态沙箱子域）      |
|  3. Shell（/a/<id>）：TopBar、History、AskPane、SharePanel + chrome / cap_* / host 协议 |
|  4. 9 大内建产物类型（docs / slides / whiteboard / design / design-system / sheets /    |
|     data / motion / page）+ 自定义 .oatype 运行态与校验打包器                           |
|  5. 原生反馈与导出：WakeRouter（5 通道批注回传）、fs.watch 热更新、Chrome CDP snapshot、   |
|     @open-artifact/export-kit + 6 个 Rust/WASM 引擎（客户端本地导出）                    |
+=======================================================================================+
```

| 层级 | 职责模块 | 归属方 | 具体复用/承接边界 |
|---|---|---|---|
| **底层** | 运行态守护与类型调度 | Open Artifact | 复用 `packages/daemon`（默认端口 `4800`，Electron 退出时随主进程优雅托管或按 30m 空闲回收）、5 层 `TypeRegistry`、`TypeServer` 与 `frame-host` |
| **底层** | 编辑器、预览、批注与导出 | Open Artifact | 复用 9 大内建产物包与编辑器、`Shell` 三协议（`chrome`/`cap_*`/`host`）、`WakeRouter`、`@open-artifact/export-kit` + WASM |
| **上层** | 意图识别与命令路由 | Crux 原生 | 在 `ThreadMessageIntake` / Composer 层实现自然语言意图预分诊，并通过 `createHarness({ commands: ['artifacts'] })` 暴露 `/artifacts` |
| **上层** | 多引擎 Harness 适配 | Crux 原生 | 修复 `PiConversationDriver` 事件过滤，并以 L3 `harness-kit` 或受控 MCP 为 `codex`/`claude`/`opencode`/`acp` 挂载统一产物工具 |
| **上层** | 宿主 UI 与空间索引 | Crux 原生 | 在 `ConversationRightPanel` 增加 `artifact` 表面；在 `CreationWorkspace`（`personal`/`team`）统一展示与打开产物，维护 `ArtifactIndex` |
| **上层** | 权限、版本与任务流 | Crux 原生 | 掌控 `owner`/`editorIds`/`reviewerIds`、`CruxRole`/`TeamRole`、`Creation` 不可变版本、`adoptForTask`、`transitionTask` 与 `outputReview` |

---

### 2.3 `/artifacts` 核心能力完整接入规划（规划设计方案）

#### 2.3.1 核心网页工具与全量产物类型覆盖

分层集成后，Crux 将无损获得 Open Artifact 全套 9+1 产物类型，重点保障 `docs`、`slides`、`whiteboard`、`design` 四大核心工具的完整运行态：

| 类型 | 底层存储结构与契约 | 交互编辑与原生核心能力 | Agent 并发控制与写入动作 | 导出与导入支持（客户端执行） |
|---|---|---|---|---|
| **`docs`**（活文档） | `doc/doc.json` + `doc/tabs/<id>.json` + `doc/history/` + `.sessions.json` | 多 Tab/Subtab 富文档；块/字符稳定 ID；标题/表格/代码/Mermaid；芯片（`date`/`mention`/`dropdown`/tab link）；**Suggesting 修订模式**；单 Tab 锁；500 版历史 | `Artifact {action:"call", name:"create\|read\|update\|batch\|delete\|import\|export\|check\|upload\|context\|asking\|snapshot"}`；强制 `ifRev`/`ifHash` 乐观锁（缺锁报 `missing_guard`，禁手改 JSON） | **导出**：`.md`, `.docx`, `.pdf`（本地 Chrome/打印）, `.html`, `.zip`；**导入**：`.md`, `.txt`, `.docx`, `.pdf`（单 Tab 限 20,000 块 / 2MB） |
| **`slides`**（演示文稿） | `project/deck.json` (`v:5`) + `deck.css` + `slides/*.html` | 16:9 (`1920×1080`) / 4:3 (`1440×1080`) 画布；受控 HTML/CSS；`clip-path:polygon`；`<aside>` 演讲者备注；`fragment` 分步动画；全屏演示器；挂载 `design-system` | Agent 直接写 `<root>/project/` + `check`/`upload`/`ds-sync`/`context`/`snapshot`（上限 500 页 / 单页 1MB，格式异常降级 `held` 只读） | **导出**：PDF（可选文本层/书签/备注）、PPTX（矢量或图片）、HTML、单页 PNG、`.zip` |
| **`whiteboard`**（协同白板） | `db/board/meta.json` + `db/elements/<id>.json`（`live-store` 实时库） | 共享无限画布；`shape`, `container`, `text`, `stroke`, `arrow`（自动路由）, `image`（支持 `by:"agent"` 手绘风 SVG：`watercolor`/`comic` 等 6 种）, `table`, `html` 微件, 贴纸投票, 实时光标与计时器 | `ArtifactData`（`get`/`list`/`query`/`set`/`update`/`delete`/`str_replace`/`batch` + `if_match` 冲突检测）；支持 `board/claim-<key>` 并发占位框（上限 800 元素 / 200KB 单元素 / 2MB 总量） | **导出**：PNG（≤4096px / 16MB 自适应缩放）、Board `.json`、`.zip` |
| **`design`**（网页/UI 设计） | `project/canvas.json` + `project/*.dc.html` | 无限画布多页 `.dc.html` 画板；`<x-dc>` + `<helmet>` + `DCLogic`（`data-props`）；`<dc-import>`/`<sc-for>`/`<sc-if>` 组件复用；点击原型播放（`is_interactive`）；便签标注；挂载 `design-system` | Agent 写 `<root>/project/` + `check`/`upload`/`ds-sync`/`context`/`snapshot`（上限 512 文件 / 256MB；禁止 `<iframe>` 与非字体外网请求） | **导出**：PNG（1×/2×、390–1920px 断点、整页 `.zip`）、JPEG、PDF、HTML（单画板 `.zip`/离线单文件/Figma 采集/全画布 `.zip`） |
| **其余 5 类 + 自定义 `.oatype`** | • `design-system`：`project/design-system.json` + `tokens.json`（供 `slides`/`design`/`data`/`motion` 通过 `uses` 挂载）<br>• `sheets`：`sheet/sheet.json` + `edits.jsonl`（`wasm-sheets` 公式引擎，导出 `.xlsx`/`.csv`）<br>• `data`：`db/dash/meta.json`（CSV/JSON/本地 MCP 查询看板，导出 PDF/HTML/JSON）<br>• `motion`：`db/film/meta.json`（纯函数时间线动画，导出 MP4/GIF/HTML）<br>• `page`：`<root>/index.html` + `.artifact.json`（自由交互页，`window.claude` 兼容）<br>• `.oatype`：自定义类型打包与 `/t/<id>` 沙箱分发 |  |  |  |

#### 2.3.2 原生预览交互、热更新与沙箱安全
- **Electron 内嵌方式**：Crux 在 `ConversationRightPanel`（右侧嵌入式面）及 `CreationWorkspace` 中，使用 Open Artifact Shell 的 **`frame` 模式**（`<iframe name="open-artifact-shell">` 挂载 `viewUrl` 并配置 `embed.origins` 白名单）或 Electron `WebContentsView` 的 **`view` 模式**（加载 `?oa_view=<ticket>`）。
- **毫秒级热更新**：底层 `type-server` 通过 `fs.watch({ recursive: true })` + 150ms 防抖监听 `project/` 并经 `_api/events`（WS/SSE）推送；Shell 下发 `files_changed` 并在 1000ms 内等待 `files_changed_ok` 增量热更新，超时自动兜底 `reloadPage()`，无需 Crux 另写文件监听与 HMR 引擎。
- **视觉自检（Snapshot）**：Agent 可调用 `Artifact {action:"call", name:"snapshot"}`（走本地 headless Chrome CDP）将渲染截图输出至 `_agent/snapshots/`（默认不入库、不同步），供多模态模型验收排版。
- **安全边界**：本地严格校验 `isLocalHost` 防 DNS 重绑定，下发 `nosniff`/`no-referrer`/`no-store`；非受信任类型（含 `.oatype`）启用 `RESTRICTED_FRAME_SANDBOX` 与 `installedTypeCsp(network)`；未声明 `embed.origins` 禁止向外部宿主传出敏感文本或本机路径。

#### 2.3.3 原生批注回传（Wake Loop）与 Crux 对话/评审桥接
- **触发采集**：用户在嵌入式 Shell 中通过**元素/文本/画板/时间戳评论**（写入 `comments.json` 或 `@agent` 提及）或 **`AskPane`**（`AgentCapability.send` / `artifacts.ask`）发起修改请求，请求体自带 `userText` 与结构化 `selectionSnapshot`（上限 4096 字节，`packages/protocol/src/wake.ts:92-237`）。
- **聚合与防注入**：Open Artifact Daemon 自动进行 `WAKE_MERGE_MS`（1500ms）合并与 `WAKE_PER_MINUTE`（20 次/分钟）限流，并封装为 `[Artifact comment sent to agent]` / `[Artifact edit request sent to agent]` 安全块。对来自团队协作者的批注，底层标记 `from.kind = 'collaborator'` 并附防提示词注入警告。
- **Crux 通道对接（L3 `wake.deliver`）**：Crux 通过 `@open-artifact/harness-kit` 实现 L3 `wake.deliver` 回调，替代轮询等待：
  - 若源对话线程处于活跃或可恢复状态：Crux 将 `WakeSource` 路由至对应线程 `ThreadCommands`（`message.dispatch` 或排队队列），返回 `delivered` / `queued` / `resumed`；
  - 若消息标记为 `from.kind === 'collaborator'`：**严禁自动作为本人 Turn 触发执行**，而是落入 Crux 的 `ReviewPanel` / 任务通知收件箱，由产物负责人手动点击「由 AI 生成修改」后显式发起 Turn（符合 `PRODUCT.md:40` “AI 会话和需要外部影响的操作由用户主动发起”）。

#### 2.3.4 原生导出能力与服务端限制
- 桌面端直接复用 `@open-artifact/export-kit` + `@open-artifact/wasm-export` + `type-server/src/docs/transfer.ts` 完成全格式导出（PDF/PPTX/DOCX/XLSX/PNG/JPEG/MP4/GIF/HTML/ZIP）。
- **明确约束**：由于 Open Artifact 自托管站点（`packages/host`）与 Crux `team-service` 均不运行 Chromium，**所有依赖浏览器排版/渲染的导出（如 `slides`/`design` 转 PDF/PNG、`motion` 转 MP4、`docs` 转带排版 PDF）必须在客户端/浏览器侧触发执行，不得承诺服务端静默批量导出**。

---

### 2.4 Harness 集成与无命令自然语言意图识别（规划设计方案）

#### 2.4.1 双层 Runtime 开放方案与打通 Crux V2 `ConversationRuntime` 多引擎驱动（`D4` 已拍板）

针对已核实的 Windows 本机运行态需求与 V2 多引擎工具断层，采用**“桌面端复用内置独立 Node 懒加载 + 引擎侧 `ArtifactMcpBridge` 最小权限白名单代理”**双层 Runtime 方案：

1. **第一层：Windows 本机 Node 运行态零新增打包（复用项目现成基建）**：
   - **【已核实现状】**项目已通过 `scripts/prepare-node-runtime.mjs`、`src/main/services/acp/node-runtime-release.json` 及 `electron-builder.yml:52-56` 内置打包了经 SHA-256 校验的官方独立 **`node-v24.12.0-win-x64/node.exe`**（放在 `resources/node-runtime/win-x64/`，满足 Node `>=22.18` 且自带 `node:sqlite`），同时 `src/main/services/acp/managed-node.ts:83-93` 显式禁止使用 `ELECTRON_RUN_AS_NODE`。
   - **打包与懒加载方案**：仿照 `scripts/prepare-pi-runtime.mjs` 范式新增 `scripts/prepare-open-artifact-runtime.mjs`，将 Open Artifact Daemon、TypeServer 与 9 大内建产物类型闭包打包至 `extraResources/open-artifact/`（独立于 ASAR 之外，彻底避开主进程 React 18 依赖冲突）；普通对话期间不启动进程，仅在用户输入 `/artifacts`、确认意图卡片或在资料空间打开产物时，通过现有 `resolveNodeRuntime()` 懒加载拉起并分配空闲本地端口，主进程退出时一并回收。
2. **第二层：主进程统一 `ArtifactMcpBridge` 最小权限白名单代理**：
   - 仿照现有 `src/main/services/knowledge-mcp/index.ts`（`KnowledgeMcpBridge`）模式，在主进程封装 `ArtifactMcpBridge` + `CruxArtifactHarnessBridge`（底层对接 Open Artifact Daemon 的 `POST /mcp` 与 `@open-artifact/harness-kit` WS `/__harness`）。
   - 该桥接层强制注入当前会话身份、`WorkspaceDirectory` 路径沙箱与 `ownerScope` 权限，且**仅放行 4 个 Open Artifact 协议工具（`Artifact` / `ArtifactData` / `ArtifactComments` / `ShowArtifact`）**，严禁顺带放开宿主机通用 Shell 或任意路径读写。
3. **五大执行引擎精准开放策略**：
   - **`pi`**：沿用 `pi/driver.ts` 现有外部 `nodeExecutable()` 与 `knowledgeMcpBridge` 模式挂载 `ArtifactMcpBridge`；同时修复 `src/main/services/conversation/providers/pi/driver.ts:423-428` 事件过滤，除 `text_delta` 外将产物工具事件映射为 V2 `work-item`（遵守 `ConversationRuntime.applyWorkItem` 在 `conversation.ts:1967-1971` 对 `event.turnIdSource !== 'host'` 与 `native_turn_id` 的校验），使产物卡片在 `ChatPage` / `CruxChatPage` 持久化并联动 `ConversationRightPanel`。
   - **`claude`**：保持 `ClaudeAdapterV2.ts:308-312` 的 `tools: []` 与 `strictMcpConfig: true` 不变（不放开 Bash/本地文件写工具）；仅在用户触发 `/artifacts` 或点击轻量确认卡片后，向 `mcpServers` 白名单注入唯一的 `open-artifact` 受控本地端点。
   - **`opencode`**：保持 `opencode/adapter.ts:26, 137` 尾部 `denyAll` 兜底规则不变，在产物模式开启时于规则头部插入仅针对 `open-artifact` MCP 工具前缀的 `allow` 规则，并同步升级 `verifyThread` 规则校验。
   - **`codex`**：在个人模式与设计/文档类受管任务中，将 Crux 自管 `open-artifact` 注册为唯一受信任白名单 MCP（或走 `dynamicTools` 桥接），继续禁止其他未知外部 MCP 与公网访问，保证 `codex/driver.ts:356-404` 审计红线不退化。
   - **`acp`（动态 ACP 驱动）**：沿用 `knowledgeMcpBridge` 路径，在产物模式激活时通过 `prepareAgentContext`（`src/main/services/acp/agent-context.ts:61`）下发受控 `ArtifactMcpBridge` 端点。
   - **会话中途切换兜底**：鉴于 `ClaudeAdapterV2.ts:300-335` 与 `opencode/adapter.ts:129-140` 在建会话时绑定工具/权限，若用户在纯文本聊至中途点击确认卡片启用产物，且原生 SDK 不支持原地热挂载 MCP，则通过现有 `resume` 机制无感热重建带产物白名单的底层 Session，保持用户对话上下文连续不断层。

#### 2.4.2 命令重命名与双层无命令自然语言意图识别机制（`D3` 已拍板：轻量确认卡片引导）

1. **斜杠命令显式映射（`/open-artifact` → `/artifacts`）**：
   - 通过 `createHarness({ commands: ['artifacts'], ... })` 将 Open Artifact 原生 `/open-artifact` 动态渲染为 `/artifacts`（`skill.get` 与 `commands.list` 自动替换 `{{command}}`）；
   - 在 `useComposerMenuItems`（`src/renderer/src/conversation-workbench/useComposerMenuItems.ts:76-91`）注册 `/artifacts` 命令补全，支持 `/artifacts docs|slides|whiteboard|design ...` 快速直达。
2. **双层无命令自然语言意图识别 + 轻量确认卡片（防误触发）**：
   - **第一层：Crux 上层轻量级语义与岗位上下文分诊（Pre-Routing）**
     - 输入信号：用户输入文本 + 角色上下文（如 `buildCruxAgentContext` 注入的岗位 `TeamRole` 如 `product`/UI 设计角色、Work vs Code 模式、当前关联任务阶段如 `design_ready`/`designing`、右侧面板是否已打开某产物）。
     - 行为（`D3` 定案）：当检测到产品/UI 等角色的高置信度创作意图（如“帮我设计一个深色模式管理后台网页”、“画个结算流程白板”、“做一份季度汇报 PPT”）且未显式输入 `/artifacts` 时，**先在消息流/输入框上方弹出轻量确认卡片**（展示推荐类型如 `design`/`slides`/`whiteboard`/`docs` 及可复用的历史相似产物，类似 Open Artifact `policy.offer`/`policy.confirm`）；用户一键点击确认后，再按需懒加载 Daemon、激活本会话 `ArtifactMcpBridge` 白名单并注入 `agentPrompt` 开画，既无需记忆命令又彻底杜绝误触发与无谓工具开销。
     - 抑制规则：普通代码问答、排障、Git/终端命令及明确只读查询（Code 模式调试类提问）不弹出卡片且不激活产物工具，防止打扰代码会话。
   - **第二层：Open Artifact 本地确定性 `quickstart` 路由（零额外 LLM 开销）**
     - 用户确认卡片或显式触发后，模型调用 `Artifact {action:"quickstart", intent}`：Daemon 在本地执行毫秒级关键词与中文 CJK 子串匹配（`tools.ts:711-714`，命中 `\p{Script=Han}` 额外 +6 分，不消耗额外外部模型 Token），返回最匹配产物类型模板、`existing` 相似历史产物（支持“继续修改旧稿”）及关联设计系统（`design-system`），并自动在 `ConversationRightPanel` 展开 `artifact` 实时预览面板。

---

## 3. R2 — 团队协作流程接入、本机保存与自有服务器部署规划

### 3.1 接入 Crux 现有团队协作流程（全链路设计）

Crux 现有协作基础设施（`CreationRecord` 不可变版本 + `ReviewPanel` 批注裁定 + `transitionTask` 11 阶段状态机 + `outputReview`）非常扎实，但其 `CreationRecord` 受限于 `CREATION_MAX_BODY_BYTES = 256 * 1024`（`src/shared/creations.ts:3`）。因此规划采用**“元数据索引与协同状态留 Crux，多文件富媒体包（Artifact Bundle）交由 Open Artifact”**的解耦模型：

```text
[1. 对话生成与本机迭代]
  Crux 对话 (意图识别 / /artifacts) --> Open Artifact Daemon 生成本地 Bundle (.artifact.json + project/doc/db)
       |
       +--> ConversationRightPanel 实时预览 (Shell frame) & AskPane 局部修改 (WakeRouter)
       v
[2. 发布为不可变团队版本 (R1..Rn)]
  用户显式点击「发布至团队空间」--> 剥离 _agent/ 与私人会话 --> 上传/同步 Bundle 至自托管存储
       |
       +--> 生成/更新 Crux CreationRecord 轻量索引 (artifactId, bundleDigest, revision R1..Rn, reviewerIds, owner/editor ACL)
       v
[3. 团队审阅与双向批注]
  审阅者 (Crux Web / 桌面端) 在 Shell 内批注 (comments.json) <-> 同步映射至 Crux ReviewPanel 批注线程
       |
       +--> 负责人执行 disposition (confirmed + finalRule) 形成可追踪裁定结论
       v
[4. 任务采纳与 11 阶段工作流流转]
  adoptForTask 将固定 (artifactId, revisionId, bundleDigest, confirmedRules) 绑定到 Crux 任务
       |
       +--> 驱动 transitionTask (design_ready -> designing -> design_review -> dev_ready ...)
       +--> 任务交付走 outputReview (awaiting_review / changes_requested / confirmed) 与 executionCreationRefSchema
```

**关键协同规则映射（对齐 `PRODUCT.md` 与 `GLOSSARY.md`）**：
1. **不可变版本原则**：本地继续编辑草稿或发布 `R2` 时，已由开发任务 `adoptForTask` 采纳的 `R1` 快照与 `confirmedRules` **绝不静默漂移**（`GLOSSARY.md:86-90`）。
2. **权限对齐**：Crux `ownerId` / `editorIds` / `reviewerIds` 与空间角色 `CruxRole`（`owner | admin | member`）、项目职能角色 `TeamRole`（`product | pm | developer | tester | admin`）作为唯一权限权威（例如产品澄清确认保持 `projectRoles.includes('product')` 校验，`src/shared/crux.ts:235-241`）。
3. **跨协作数据模型突破**：在 `CreationRecord`（或新建 `ArtifactBundleRef` 字段）中仅保留轻量级指针（`artifactId`、`type`、`entryPath`、`bundleManifestDigest`、`revisionId`、封面缩略图元数据），突破 `256 KiB` 单正文文本墙限制。

---

### 3.2 模式一：本机保存（Local Mode）架构与约束

**适用场景**：个人 Work/Code 探索、未连接团队服务器（`workspaceContext.state === 'local'`，默认 `actorId = 'local-owner'`）、对本地隐私和离线可用性有严格要求的场景。

| 维度 | 【规划设计方案】本机模式落盘与数据流 | 衔接方式与【已核实约束条件】 |
|---|---|---|
| **存储目录策略** | • **Work 模式**：写入 Crux 应用托管持久目录 `<userData>/conversation-v2-workspace/artifacts/<slug>`（或 `<userData>/creations/local-bundles/<id>`），向 Open Artifact Daemon 显式传入 `folder`/`location`。<br>• **Code 模式**：写入当前授权工程目录（如 `<project>/.trellis/artifacts/<slug>` 或用户指定目录），并开启 `OPEN_ARTIFACT_WORKSPACE_FOLDERS_ONLY=1` 启动 `WorkspaceDirectory` 真实路径与 `inode` 沙箱，防止 symlink 越权读写。 | • 覆盖 Open Artifact 默认的 `~/OpenArtifact/<project>/<slug>` 规则（利用其 `folder > location > workspace` 最高优先级，`packages/daemon/src/settings.ts:196-235`）。<br>• **隐私红线**：`PRODUCT.md:32-34` 与 `GLOSSARY.md:107-109, 140` 规定个人 Work 目录与 `<userData>/private-conversations/` 属于私人持有，**绝不自动扫描或静默上传至任何团队空间**。 |
| **本机索引与重开** | Crux 维护本地 `ArtifactIndex`（对齐 `docs/artifacts-space-design.md:107-117`），记录 `artifactId`、`type`、`sourceRef`、来源会话 ID 与修订基线；在「资料空间 -> 我的文档与产物」直接按类型筛选并打开。 | • 打开产物只启动阅读/预览，**不自动激活大模型**（`PRODUCT.md:39`）。<br>• 原来源会话归档或丢失时，支持切换「围绕此产物新建会话」并携带当前选区/文件路径继续编辑。 |
| **本机转团队晋升** | 用户在本机打磨完成后，通过显式动作「发布至团队空间」触发：仅打包所选版本产物目录（排除 `_agent/`、`snapshots/`、本地对话提示词），执行一次打包发布。 | • 校验当前操作者具备目标空间的创建/发布成员权限；本机 `local-owner` 身份不自动等同于远端空间管理员身份（`docs/artifacts-space-design.md:39`）。 |

---

### 3.3 模式二：部署到自有服务器（Self-Hosted Server Mode）架构与约束

**适用场景**：团队空间共享（`workspaceContext.state === 'connected'`）、多人协同评审与批注、`packages/team-web` 在线浏览、研发任务采纳交付。

#### 3.3.1 自托管拓扑衔接方案

Crux 现有 `packages/team-service`（Fastify + `node:sqlite`，默认端口 `5441`，Docker Compose 部署于 `/var/lib/trellis-team`）与 Open Artifact `packages/host`（Node + `node:sqlite`，双源隔离 `OA_APP_ORIGIN` + `OA_CONTENT_ORIGIN`，`host-plugin` v1）在技术栈上高度同构（均为 **Node + `node:sqlite`**）。规划采用**“双服务同构协同 + `host-plugin` 统一鉴权”**拓扑：

1. **控制面归 `team-service`**：继续负责用户登录（scrypt / OIDC PKCE）、设备配对（`Bearer td_...`）、组织/空间/项目权限、CAS 任务命令流及 `CreationRecord` / 任务引用表。
2. **产物托管面由 `packages/host` 承接（通过反向代理如 Caddy 统一暴露）**：
   - 加载定制 **`crux-host-plugin`**（实现 `packages/host-plugin/src/contract.ts` v1 接口）；
   - `auth.*` / `authz.*` 回调直接校验 Crux 的 `tp_team_session`（Web）或 `Bearer td_...`（桌面端），并**在服务端插件层与数据库映射表补充 `spaceId` / `projectId` / `CruxRole` / `TeamRole` 归属隔离**（填补 Open Artifact 原生 `host` 中 `artifacts.workspace_id` 字段未使用的缺口）；
   - 通过 `on.*` 事件钩子（发布、评论、修订）反向通知 `team-service` 更新对应 `CreationRecord` 版本指针与任务评审状态。
3. **双源安全隔离（强制要求）**：配置独立域名或子域区分 **`OA_APP_ORIGIN`**（宿主控制与鉴权 API）与 **`OA_CONTENT_ORIGIN`**（用户/AI 生成的 HTML/JS 产物沙箱渲染域）。若内网部署受限只能单域名（`OA_CONTENT_SAME_SITE=true`），则必须遵守 Open Artifact 原生安全降级策略：**禁用自由 `page` 类型与 `.oatype` 在线发布**（`docs/hosting.md`）。

#### 3.3.2 数据流向、同步冲突与关键约束

1. **端到端数据流向**：
   - **AI 执行仍在桌面端**：与 `team-service` 现行边界一致，桌面端 Electron + Open Artifact Daemon 负责全部 AI 推理与多文件编辑（服务端绝不承担大模型调度）。
   - **双向同步（`remote add` + `publish`）**：用户发起空间发布或同步后，桌面端 Daemon 通过 `remote` 链路将本地 Bundle 同步至自托管 `host`（单次上传受 Node `host` 100 MiB / Crux `MAX_PROJECT_BYTES = 128 MiB` 配额约束，按 `D2` 决策在 Phase 3 结合 Bundle 体积按需上调项目配额）。
   - **冲突与锁定规则**：遵循 Open Artifact 既有冲突模型——并发修改冲突时**远端站点版本胜出**，客户端本地未提交冲突文件自动备份至 `_agent/conflicts/`，供人工比对；`docs` 与 `sheets` 类型在挂载远程协作后，本地文件夹自动转为只读镜像，所有写入通过服务端原子操作日志完成。
2. **`packages/team-web` 协同界面集成**：
   - `packages/team-web` 当前已挂载 `CruxWorkspace`、`Documents`、`People`、`Devices`（`packages/team-web/src/App.tsx:86-88`），无 AI 对话与画布。
   - 在 `Documents` / 空间文档详情页通过 Shell `frame` 模式安全嵌入自托管 `host` 的 `/a/<id>` 页面（指向 `OA_CONTENT_ORIGIN`），即可让团队产品、测试、管理成员直接在浏览器中阅读交互式 `design` 原型、`slides` 演示稿、`docs` 活文档、`whiteboard` 画板并下发元素级批注，再经 `crux-host-plugin` 回流至任务 `ReviewPanel` 与桌面端作者的 `WakeRouter`。
3. **服务端核心约束清单**：
   - **无服务端浏览器导出**：自托管 `host` 与 `team-service` 不包含 Chromium，Web 端导出 PDF/PNG/PPTX 需在用户本地浏览器完成或由桌面端生成附带件。
   - **内网权限与受控只读外链（`D5` 已拍板）**：`team-service` 处于 `intranet | local` 协作模型，默认所有 `/a/<id>` 读写与批注均须经 Crux 空间成员 RBAC 校验，且关闭公网/LAN 无控明文分享；**允许空间管理员按空间显式开启“内网免登只读链接”**（经 `crux-host-plugin` `authz.*` 校验空间开关与有效期，免登访问者严格锁定只读、禁止编辑与评论回写）。

---

## 4. R3 — 与现有“文档与产物”体系的定位对比与演进分析

### 4.1 Crux 资料空间现有“文档与产物”模块全量盘点

| 现有模块 / 概念 | 源码依据（`file:line`） | 当前能力与数据归属 | 已核实局限性 |
|---|---|---|---|
| **1. `CreationRecord` (`document` / `prototype`)** | `src/shared/creations.ts:3-130`<br>`src/renderer/src/creations/CreationWorkspace.tsx:349-442` | Markdown/HTML 单正文存储；支持 `personal`/`team` 双域、`R1..Rn` 不可变版本、`ReviewPanel` 锚定批注、`adoptForTask`、12 KiB 单轮 `GenerationPanel` 补丁 | 正文硬限 `256 KiB`；仅纯文本 `<textarea>` 编辑；无多文件/多媒体资源包；AI 修订非 Agent 工具循环 |
| **2. 会话需求文档 (`ConversationRequirements`)** | `src/main/services/private-conversations/requirements.ts:81+`<br>`src/shared/ipc-channels.ts:42-52` | 私有会话中起草 PRD 草稿、AI 选区润色（`polish`）、交接为 Trellis 任务（`task.json` + `prd.md`） | 聚焦旧版私有会话内结构化 PRD 起草，未接入 V2 多产物工作台 |
| **3. 仓库知识库与规范 (`KnowledgePage` / `SpecPage`)** | `src/renderer/src/pages/Knowledge.tsx:101-160`<br>`src/renderer/src/pages/Spec.tsx:40-51`<br>`src/main/services/knowledge.ts:6-16` | WeKnora 企业知识库 + 本机 5 库（`requirements`/`spec`/`wiki`/`archive`/`notes`）CJK TF-IDF 检索 + `.trellis/spec/` 规范树在线编辑 | 面向静态工程知识检索与规范治理，不承担多模态交互产物创作 |
| **4. 通用阅读器与未挂载 Office 预览** | `src/renderer/src/components/ArtifactViewer.tsx:19-28`<br>`src/renderer/src/creations/Conversation{Docx,Pdf,Table,Image}Preview.tsx` | `ArtifactViewer` 支持 MD/Mermaid/ASCII/JSON/Diff；4 个 `Conversation*Preview` 封装了 `mammoth`/`pdfjs-dist`/`csv-parse` | 4 个 `Conversation*Preview` 目前**未在任何活跃页面中挂载**，处于孤立待整合状态 |
| **5. 设计画布 (`DesignWorkspace`)** | `src/renderer/src/designs/DesignWorkspace.tsx:33`<br>`src/main/services/design-workspace/service.ts:63-151`<br>`src/main/services/pi/engine/design-generation.ts:122-209` | 多页（≤8 页）自包含 HTML 画布、DOM 点选、局部候选修改、原型播放、ZIP/HTML 导出；手动 `preparePublish` 转 `Creation` | **强绑定 Pi 引擎**；总容量 ≤512 KiB 禁外链；未嵌入 `ConversationRightPanel`；无服务端原生态存储 |
| **6. 白板 V2 (`WhiteboardV2`)** | `src/shared/creation-whiteboard-v2.ts:5-13`<br>`src/renderer/src/creations/WhiteboardEditor.tsx:1-40` | 基于 `@xyflow/react` 的文本节点连线图（≤64 节点 / 128 连线 / 256 KiB） | 契约硬编码 `scope: 'local'`、`teamSharing: false`、`taskAdoption: false`；无自由手绘、无图形/图片、无 AI 协作 |
| **7. 幻灯片 (`slides`) 与图表 (`chart`)** | `src/renderer/src/designs/DesignLibrary.tsx:54-100`<br>`src/renderer/src/creations/CreationWorkspace.tsx:426, 587-588` | 仅在 `DesignNewTypes` 新建网格展示图标卡片 | 点击后均回退至 `CreateCreationDialog`（`document`/`prototype`），**无真实幻灯片或图表引擎** |

> 注：`KnowledgePage`（本机 5 库、WeKnora、`SpecPage`）与 `ConversationRequirements` 分别承担**工程静态知识/规范**与**Trellis 任务立项输入**职责，与 `/artifacts` 交互式产物定位不同，不在“替代”讨论范围内。下文定位对比聚焦于与 `/artifacts` 功能重叠或互补的 **创作与产物载体模块（`CreationWorkspace` 文档/原型、`DesignWorkspace`、`WhiteboardV2`、`slides`/`chart` 入口、未挂载 `Conversation*Preview`）**。

---

### 4.2 两种产品定位方案的客观对比（不预设结论）

#### 定位 A：作为补充能力接入，并与现有体系并存互通

- **核心策略**：保留现有 `CreationRecord`（256 KiB 轻量文档/单页原型）、`DesignWorkspace`（Pi 快速 HTML 草稿）与 `WhiteboardV2`（本机 ReactFlow 节点图）原样运行；`/artifacts` 作为“重交互/多模态产物引擎（`/artifacts`）”以独立卡片与面板形式接入 `CreationWorkspace` 与 `ConversationRightPanel`，并通过适配层（`ArtifactIndex` + `publish` 映射）与团队空间互通。
- **主要收益**：
  1. **零回归风险与最快上线**：现有 Pi `design_open` 工作流、已发布 `Creation` 数据、旧任务引用（`adoptions`）和 `WhiteboardV2` 用户草稿无需数据迁移即可 100% 保留。
  2. **轻量场景保留极简路径**：纯文本轻量 Markdown 方案（< 256 KiB）仍可在 `CreationDetail` 与 `team-web` 中免启动外部 Daemon 秒开编辑，不依赖 `4800` 端口进程。
  3. **立刻填补绝对空白**：快速补齐目前完全缺失的 `slides`、`chart/data`、自由 `whiteboard` 和多引擎（Codex/Claude）产物能力。
- **改造成本**：**低-中**。主要成本集中在 `ConversationRightPanel` 嵌入、V2 Harness 桥接与 `CreationWorkspace` 列表混排。
- **主要风险与代价**：
  1. **双套“设计/文档/白板”导致心智分裂**：用户面临“用旧设计稿还是用 `/artifacts design`？”、“用 ReactFlow 旧白板还是 `/artifacts whiteboard`？”的选择困惑，同属一类产物却有两套保存路径与批注面板（`ReviewPanel` vs `AskPane`）。
  2. **长期双轨维护成本**：团队需同时维护两套 HTML 沙箱桥（`trellis-design/v1` vs Open Artifact `Shell`）、两套导出代码和两套预览组件。
- **适用边界**：适合 **Phase 1–2 验证期**、或存在大量已固化 `DesignWorkspace` / `Creation` 生产历史数据且追求平滑过渡的团队。

#### 定位 B：规划逐步替代或统一现有对应功能

- **核心策略**：将 `/artifacts` 确立为 Crux 资料空间中**新一代统一的产物创作与运行底座**：立即由 `/artifacts` 接管空壳 `slides`/`data(chart)` 与受限 `whiteboard`；制定迁移窗口，将 `DesignWorkspace` 收敛为 `/artifacts design`、将 `CreationWorkspace` 升级为“基于 Artifact Bundle 的统一工作台”，而原有 `CreationRecord` 退化/收敛为后端**纯元数据索引、RBAC 权限锚点与任务采纳凭证**（完全契合 `docs/artifacts-space-design.md:107-143` 的重构愿景）。
- **主要收益**：
  1. **单一心智模型与交互一致性**：所有类型（`docs`/`slides`/`whiteboard`/`design`/`sheets`/`data`/`motion`）共享同一套斜杠/自然语言触发、同一套 `ConversationRightPanel` 工作台、同一套 `AskPane` 批注唤醒与版本历史，消除概念割裂。
  2. **彻底解除容量与能力瓶颈**：打破 `CreationRecord` 256 KiB 正文与 `DesignWorkspace` 8 页/512 KiB 的硬编码枷锁，同时让白板（`whiteboard`）直接获得多人协同共享与任务采纳能力。
  3. **长期工程维护收敛**：停止对旧版 `DesignWorkspace` 独立画布和受限 `WhiteboardV2` 投入演进成本，全量押注 Open Artifact 上游生态。
- **改造成本**：**高**。需完成：(a) 自托管 `packages/host` + `crux-host-plugin` 的生产级部署与安全验证；(b) `CreationDetail`/`ReviewPanel` 与 Open Artifact `comments.json` 双向同步机制；(c) 存量 `CreationRecord`、`DesignWorkspace` 文档和 `WhiteboardV2` SQLite 数据的只读兼容适配器或格式转换器。
- **主要风险与代价**：
  1. **历史数据迁移与兼容风险**：现有 `WhiteboardV2`（`@xyflow/react` 节点图）与 `DesignWorkspace`（`.tpanel-design` + `manifest.json`）的 Schema 与 Open Artifact `live-store` / `.dc.html` 不兼容，强制迁移易造成排版偏差或旧任务链接（`adoptions` / `executionCreationRefSchema`）失效。
  2. **强绑定外部运行态风险**：所有文档/白板/设计查看均强依赖 Open Artifact Daemon 与 TypeServer 进程健康度（Windows 环境下的进程拉起稳定性、防火墙拦截、端口占用需充分压测）。
- **适用边界**：适合已决定将 `/artifacts` 作为 Crux 核心护城河、追求彻底消除技术债且有足够研发周期完成服务端统一托管与旧数据只读适配的产品阶段。

#### 横向决策矩阵总览

| 对比维度 | 定位 A：补充并存互通 | 定位 B：逐步替代统一 |
|---|---|---|
| **`slides` / `data(chart)`** | 唯一选择（原为空壳，直接由 `/artifacts` 填充） | 直接由 `/artifacts` 填充 |
| **`whiteboard`** | 旧 `WhiteboardV2` 保留为本机轻量流程图；`/artifacts whiteboard` 主打团队自由画板 | 新建统一走 `/artifacts whiteboard`，`WhiteboardV2` 仅作旧数据只读兼容（与 `docs/artifacts-space-design.md:125` 一致） |
| **`design`** | `DesignWorkspace`（Pi 快照）与 `/artifacts design` 双入口并行 | `/artifacts design` 统一承接多引擎（Pi/Codex/Claude）设计稿生成，逐步下线旧建入口 |
| **`docs` 与 `CreationRecord`** | `CreationRecord` 继续存 256 KiB 内 Markdown；大文档/多 Tab 走 `/artifacts docs` | `CreationRecord` 转型为“权限/任务采纳索引表”，正文与多文件资源全面迁移至 Artifact Bundle |
| **数据迁移负担** | **极低**（不迁移存量数据） | **中-高**（需构建 `ManagedCreationAdapter` 等兼容层，保证旧 `revisionId`/`bodyDigest` 引用不断链） |
| **用户心智复杂度** | **较高**（存在功能重叠入口） | **低**（单一心智、单一入口） |
| **短期交付速度** | **快**（可先行交付本机 MVP） | **慢**（强依赖服务端改造与旧模块收敛） |

> **【已拍板结论（`D1`）】**：经评审确认选用**定位 B（直接替换并统一现有对应模块）**。后续规划中，所有新产物创建入口（文档、幻灯片、白板、网页/UI 设计等）统一收敛至 `/artifacts` 底座，`CreationRecord` 转型为权限、不可变版本（`R1..Rn`）与任务采纳索引锚点；对于历史已落盘的 `DesignWorkspace`（`.tpanel-design`）、`WhiteboardV2`（`whiteboards.sqlite`）及存量任务采纳引用，提供只读兼容适配器保底不断链，不再保留并行的旧版新建入口。

---

## 5. R4 — 现状核实、已拍板决策与分阶段落地建议

### 5.1 核实现状与已拍板产品/架构决策清单（`D1–D5` 全部定案）

| 类别 | 编号 | 核心条目与最终拍板结论 |
|---|---|---|
| **已核实现状** | `S1` | Open Artifact（`v0.17.0`）已完备具备 Daemon（4800）、9 大类型、Shell 三协议、`WakeRouter` 5 通道、`export-kit`（客户端）、`harness-kit` 及 Node/CF 自托管站点；**明确不具备**服务端 Chromium 导出、`host` 多租户 `workspace_id` 隔离、`opencode`/`acp` 原生 Profile 及默认 `/artifacts` 命令名（默认是 `/open-artifact`）。 |
| **已核实现状** | `S2` | Crux 已完备具备 `KnowledgePage -> SpaceKnowledgeHub -> CreationWorkspace` 资料空间架构、`CreationRecord` 评审/采纳状态机、`transitionTask` 11 阶段工作流、`team-service`、内置独立 Node `v24.12.0` 打包链及 `KnowledgeMcpBridge` 受控工具范式；**明确存在** V2 `PiConversationDriver` 丢弃工具/产物事件、无自然语言意图分类器、`Creation` 256 KiB 文本墙、`WhiteboardV2` 锁死本机、`slides`/`chart` 空壳及 `team-web` 无交互画布等现状。 |
| **【已拍板决策 1】** | **`D1`（R3 定位选择）** | **定案：定位 B — 直接替换并统一现有模块**。新建入口统一收口至 `/artifacts`（替代旧 `DesignWorkspace`、`WhiteboardV2`、`slides`/`chart` 空壳及超限文档正文），`CreationRecord` 转型为轻量索引与任务/权限锚点；存量历史数据与已采纳任务引用保留只读兼容层，确保不断链、不丢数据。 |
| **【已拍板决策 2】** | **`D2`（自托管部署拓扑）** | **定案：选项 2a — 双服务共部署（`team-service` + `packages/host` + `crux-host-plugin`）**。服务端面向企业服务器部署（Docker + 反向代理双源隔离），桌面端运行在用户本机；项目存储配额在 Phase 3 结合 Bundle 体积按需上调。 |
| **【已拍板决策 3】** | **`D3`（无命令意图识别交互）** | **定案：选项 3b — 弹出轻量确认卡片引导**。对话中识别到产品/UI 创作意图时，先弹出轻量建议/确认卡片让用户一键确认，再触发工具授权与右侧画布生成，兼顾自然触发体验与防误触发、零冗余开销。 |
| **【已拍板决策 4】** | **`D4`（Runtime 开放方案）** | **定案：复用内置独立 Node `v24.12.0` 懒加载 Daemon + `ArtifactMcpBridge` 最小权限白名单向 5 大引擎开放**。Windows 端复用现有 `resources/node-runtime/win-x64/node.exe`（严禁 `ELECTRON_RUN_AS_NODE`）外置打包 `extraResources/open-artifact/`；AI 侧仿照 `KnowledgeMcpBridge` 仅在用户显式触发或确认卡片后按白名单放行 4 个 Open Artifact 工具（不放开 Shell/全盘写），Claude/OpenCode 会话中途切换走 `resume` 无感热重建兜底。 |
| **【已拍板决策 5】** | **`D5`（内网免登只读外链）** | **定案：允许（按空间开关）**。默认保持空间 RBAC 鉴权，允许空间管理员按空间单独开启“内网免登只读链接”，经 `crux-host-plugin` 严格限制为只读浏览、不可编辑或回写评论。 |

---

### 5.2 分阶段落地建议与风险缓解路径（已对齐 `D1–D5`）

| 阶段 | 阶段目标 | 核心交付范围（规划建议） | 可验证退出标准（Exit Criteria） |
|---|---|---|---|
| **Phase 1：本机底座与 V2 链路打通（MVP）** | 零服务端改动，复用内置 Node `v24.12.0` 在本机跑通 `/artifacts` 全类型与 V2 对话嵌入 | 1. 新增 `scripts/prepare-open-artifact-runtime.mjs` 并在 `electron-builder.yml` 增加 `extraResources/open-artifact/`；主进程通过 `resolveNodeRuntime()` 懒加载托管 `OpenArtifactDaemonManager`（动态空闲端口、`WorkspaceDirectory` 沙箱、退出回收）。<br>2. 仿照 `KnowledgeMcpBridge` 实现主进程 `ArtifactMcpBridge` + `@open-artifact/harness-kit` 适配器并映射命令 `/artifacts`。<br>3. 修复 `PiConversationDriver` 事件过滤，先让 Pi + Codex 在 V2 对话中调通 `Artifact` 工具；在 `ConversationRightPanel` 新增 `artifact` 标签页嵌入 Shell `frame`。<br>4. 在「我的文档与产物」接入本机 `ArtifactIndex`，启用 `docs`/`slides`/`whiteboard`/`design` 真实创建与导出。 | • 在 `ChatPage` 输入 `/artifacts slides ...` 或 `/artifacts whiteboard ...` 可在右侧面板实时热更新预览。<br>• 触发 `AskPane` 批注后 `WakeRouter` L3 回调成功将修改指令送达 V2 对话并完成局部更新。<br>• 客户端导出 PPTX/PDF/PNG 正常，未登录团队服务器时完全独立可用，且安装包未引入第二份 Node 运行时。 |
| **Phase 2：轻量卡片意图识别与 5 引擎补齐** | 落地 `D3` 轻量确认卡片与 `D4` 全引擎白名单开放 | 1. 上线双层意图分诊器（Crux 角色/语义预分诊 + 轻量确认卡片 UX + Open Artifact 本地 `quickstart` 确定性打分），实现产品/UI 自然语言引导确认并复用相似旧产物。<br>2. 按 `D4` 为 `ClaudeDriver`（保持 `tools: []` 仅注 MCP 白名单）、`OpenCodeDriver`（`denyAll` 头部追加白名单）、`RegisteredAcpDriver` 接入 `ArtifactMcpBridge`，并实现纯文本会话中途开产物的 `resume` 无感热重建。<br>3. 联动 Crux 本地私有隔离规则，确保个人 Work 与 Code 目录严禁越权互串。 | • 切换至产品/UI 对话，发送“帮我设计一个订单追踪后台原型网页”而不带 `/artifacts`，界面弹出轻量确认卡片；点击确认后拉起 `design` 画板与预览，拒绝则不启动 Daemon。<br>• 切换 Pi / Codex / Claude / OpenCode 均具备一致的产物创建与批注回传能力，且无越权 Shell 工具暴露。 |
| **Phase 3：双服务自托管上线与团队协作流** | 按 `D2`/`D5` 部署双服务，打通空间发布、不可变版本审阅、任务采纳与 `team-web` 协同 | 1. 按 `D2` 部署 `team-service` + `packages/host`（Docker + Caddy 双源隔离），实现 `crux-host-plugin` v1，打通 scrypt/OIDC/设备配对、`spaceId`/`CruxRole`/`TeamRole` 隔离与 `D5` 空间级内网免登只读开关。<br>2. 扩展 `CreationRecord` 轻量索引字段，实现「本机产物一键发布至团队空间」（剥离私有日志/会话）。<br>3. 双向同步 `comments.json` 与 `ReviewPanel` 批注裁定（`disposition`），支持 `adoptForTask` 锁定修订号进入 `transitionTask` 11 阶段流转。<br>4. 在 `packages/team-web` `Documents` 页嵌入受控 Shell `frame` 供 Web 成员只读审阅与批注。 | • 成员 A 本机发布 `R1` 至空间，成员 B 在 `team-web` 查看交互式 `slides`/`design` 并批注；协作者批注带 `collaborator` 警告且不自动触发作者 AI。<br>• 开启某空间内网免登只读链接后，内网浏览器可只读打开对应产物且无法写入/评论。<br>• 任务采纳 `R1` 后，成员 A 本机再改至 `R2`，任务侧仍严格锁定 `R1` 快照与已确认规则。 |
| **Phase 4：按 `D1` 全面替换与存量只读收敛** | 按已拍板的定位 B 完成旧模块退场与统一入口收口 | 1. `CreationWorkspace` 与资料空间所有新建入口（文档、白板、设计、幻灯片、图表）全面替换为 `/artifacts` 底座，移除 `DesignNewTypes` 空壳回退与独立旧建入口。<br>2. 为存量 `DesignWorkspace`（`.tpanel-design`）、`WhiteboardV2`（`whiteboards.sqlite`）及旧 `CreationRecord` 正文落地只读兼容适配器（`LegacyReadOnlyAdapter`），保持旧任务引用不断链。<br>3. 下线冗余的旧版双轨画布写入逻辑，沉淀统一规范。 | • 全量新建产物均走 `/artifacts` 单一心智与统一工作台。<br>• 历史已采纳任务引用、旧 ID、旧设计稿/白板与旧评审意见 100% 可只读回溯打开，无断链与数据丢失。 |

**核心技术风险与前置缓解**：
1. **Windows 进程管理、端口抢占与包体增量**：Open Artifact Daemon 默认监听 `4800`，Windows 下多实例或防火墙可能拦截。缓解：复用内置 Node `v24.12.0` + 由 Crux 主进程懒加载并动态分配空闲端口（`OPEN_ARTIFACT_PORT`），绑定 `$OPEN_ARTIFACT_HOME` 至独立 `<userData>/open-artifact`，退出时发送关闭信号防僵尸进程；在 Phase 1 打包阶段实测 `extraResources/open-artifact/` 与 WASM 带来的安装包体积增量。
2. **双 React / Tailwind 运行时隔离**：严禁在主渲染进程直接 `import` Open Artifact 编辑器源码包，严格通过 `TypeServer` 独立端口与 Shell `<iframe sandbox>` 隔离运行，彻底规避 React 18 与 React 19、Tailwind v3 与 v4 的全局冲突。
3. **会话中途切换工具配置（Claude / OpenCode）**：两者的工具/权限均在建立会话时锁定，Phase 2 需验证原生 SDK 是否支持热更新 MCP，否则采用 `resume` 无感热重建底层 Session 兜底，避免中断用户对话。
4. **无 Chromium 服务端导出预期管理**：在 `team-web` 界面中对需浏览器渲染的导出按钮明确标注“请在桌面端或使用当前浏览器打印导出”，避免服务端报错。

---

## 6. 调研依据与源码索引（Evidence & Reference Index）

### 6.1 外部参考仓库依据：`JimLiu/open-artifact`

> **核实来源**：`https://github.com/JimLiu/open-artifact`（分支 `main`，Commit `b371f010403371d521d7f924599088c4c4bc5600`，版本 `0.17.0`，许可 `Apache-2.0`）。

- **协议与工具契约**：`packages/protocol/src/{tools,wake,shell,harness,skill,prompt,settings,type-authoring,page-capabilities}.ts`（含 `SKILL_COMMAND = 'open-artifact'`、`BUILTIN_TYPE_IDS`、Shell 三协议、`WakeSource`、`DEFAULT_SETTINGS.serverPort = 4800`）。
- **Daemon、意图打分与 Harness**：`packages/daemon/src/{daemon,tools,types,mcp,mcp-app,hook-dialects,type-packages}.ts`（含 `tools.ts:711-714` 本地 `quickstart` CJK 打分、`types.ts:458-518` 5 层注册表、`mcp-app.ts` `ShowArtifact`）、`packages/daemon/harnesses/*.json`（10 个 Profile，无 `opencode`/`acp`）、`packages/harness-kit/src/index.ts`。
- **TypeServer、Shell 与导出**：`packages/type-server/src/{server,http,snapshot,sharing,docs/transfer}.ts`（含 `server.ts:927-964` 热更新监听）、`packages/shell/src/shell/{bridge,components/Stage,components/AskPane,components/SharePanel}.tsx`、`packages/runtime/src/capabilities.ts:931-944`、`packages/export-kit/`、`Cargo.toml:3-19`（6 个 WASM Crate）。
- **9 大内建产物类型**：`artifact-types/{docs,slides,whiteboard,design,design-system,sheets,data,motion,page}/artifact-type.json` 与 `SKILL.md`、`packages/docs-editor/src/topbar/export.ts:44-77`、`packages/slides-editor/src/services/exports.ts`、`packages/whiteboard-editor/src/services/export.ts`、`packages/design-editor/src/lib/export-formats.ts`。
- **自托管与插件**：`packages/host/README.md:479-492`（无浏览器说明）、`packages/host/src/core/{catalog/schema,authz/access}.ts`（`artifacts.workspace_id` 未使用）、`packages/host-cloudflare/`、`packages/host-plugin/src/contract.ts`、`docs/hosting.md:63-105, 206-235`。

### 6.2 本项目源码依据：`d:\my_demo\trellis-panel`

- **产品与设计规范基线**：`PRODUCT.md:1-76`、`GLOSSARY.md:1-148`、`DESIGN.md:1-695`、`docs/artifacts-space-design.md:1-154`。
- **资料空间与导航**：`src/renderer/src/my/navigation.ts:10, 74-82`、`src/renderer/src/my/layout/ModuleLinks.tsx:45-53`、`src/renderer/src/pages/Knowledge.tsx:101-160`、`src/renderer/src/knowledge/SpaceKnowledgeHub.tsx:19-167`、`src/renderer/src/crux/WorkspaceNavigation.tsx:454-464`、`src/renderer/src/pages/Spec.tsx:40-51`、`src/main/services/knowledge.ts:6-16`。
- **现有“文档与产物”模块**：
  - Creations：`src/shared/creations.ts:3-130`、`src/shared/creations-domain.ts:30-132`、`src/renderer/src/creations/CreationWorkspace.tsx:31, 349-442, 582-592`、`src/renderer/src/creations/ReviewPanel.tsx:65`、`src/renderer/src/creations/PrototypePreview.tsx:27`、`src/renderer/src/creations/GenerationPanel.tsx:9`、`src/shared/creation-ai.ts:37, 56`、`src/main/services/creations/store.ts:27, 80, 84`。
  - Design Workspace：`src/renderer/src/designs/DesignLibrary.tsx:54-100`、`src/renderer/src/designs/DesignWorkspace.tsx:33, 135-142`、`src/main/services/design-workspace/service.ts:24, 63-65, 134`、`src/main/services/design-workspace/storage.ts:13, 38, 46`、`src/shared/design-generation.ts:4-9, 56, 96-97`、`src/shared/design-prototype.ts:7, 60-204`。
  - Whiteboard V2：`src/shared/creation-whiteboard.ts:3-48`、`src/shared/creation-whiteboard-v2.ts:5-13, 22-46`、`src/renderer/src/creations/WhiteboardEditor.tsx:1-40`、`src/main/services/creations/whiteboard-v2-store.ts:29, 40`。
  - 需求、阅读器与未挂载预览：`src/main/services/private-conversations/requirements.ts:81+`、`src/renderer/src/components/ArtifactViewer.tsx:19-28`、`src/renderer/src/creations/Conversation{Docx,Pdf,Table,Image}Preview.tsx`。
- **Node 打包运行时与受控 MCP 桥基建**：
  - 独立 Node 运行时与打包：`package.json:21-28`、`electron-builder.yml:22-56`、`scripts/prepare-node-runtime.mjs:1-159`、`scripts/prepare-pi-runtime.mjs:1-70`、`scripts/package-desktop.mjs:1-24`、`src/main/services/acp/node-runtime-release.json:1-12`、`src/main/services/acp/managed-node.ts:59-100`。
  - 本地受控 MCP 桥范式：`src/main/services/knowledge-mcp/index.ts:1-27`。
- **V2 对话内核、Harness 与触发器**：
  - 运行时与编排：`src/main/daemon/runtime/index.ts:152-154`、`src/main/daemon/runtime/conversation.ts:136, 1520-1526, 1967-1971`、`src/main/services/conversation/orchestration/{ThreadMessageIntake,ThreadCommands,EffectWorker,DelegatedWork}.ts`、`src/main/services/conversation/providers/registry.ts:271-278`。
  - 各驱动实现与断层：`src/main/services/conversation/providers/pi/driver.ts:59-71, 73, 179-185, 423-428, 453-470`、`src/main/services/pi/engine.ts:5-8, 489-504, 537-540`、`src/main/services/pi/engine/design-generation.ts:6-9, 94-99, 110-209`、`src/main/services/pi/engine/web-preview.ts:6-27`、`src/main/services/pi/engine/resources.ts:11-17, 79-100`、`src/main/services/conversation/providers/codex/driver.ts:126, 279-304, 356-412`、`src/main/services/conversation/providers/claude/ClaudeAdapterV2.ts:261, 300-335`、`src/main/services/conversation/providers/opencode/adapter.ts:26, 38, 104-105, 129-140`、`src/main/services/conversation/providers/acp/driver.ts:389-422`。
  - 前端面板与触发器：`src/renderer/src/conversation-workbench/ConversationRightPanel.tsx:18-27`、`src/renderer/src/conversation-workbench/useComposerMenuItems.ts:28-43, 76-91`、`src/renderer/src/conversation-workbench/composerSlashCommandSearch.ts:17-36`、`src/renderer/src/crux/agent-chat-bridge.ts:67-132`、`src/renderer/src/pages/Chat.tsx:103`、`src/renderer/src/crux/pages/CruxChatPage.tsx:11`。
- **团队协作流、权限与自托管服务端**：
  - Crux 角色与状态机：`src/shared/crux.ts:45, 235-241`、`src/shared/team-platform.ts:12`、`src/shared/crux-domain/workflow.ts`、`src/shared/crux-domain/transition-task.ts`、`src/shared/crux-schema.ts:19, 68-108`、`src/shared/team-task-materials.ts:9`、`src/shared/team-execution-artifacts.ts:12-13`、`src/renderer/src/crux/pages/task-detail/TaskConversationResults.tsx:12, 36-60`、`src/renderer/src/crux/task-output-review/task-output-review.tsx:35-62`。
  - `team-service` 与 `team-web`：`packages/team-service/src/{config,cli,routes,auth,store-core,store-schema,creations,creations-schema,crux-workspace,crux-workspace-routes}.ts`、`packages/team-web/src/App.tsx:86-88`、`compose.yaml:1-52`。

---

## 7. 本地化分层（方案 B）与平滑演进至 Fork 自研（方案 C 扩展口）

由于 `@open-artifact/cli@0.17.0` 仅对 Shell/Home 外壳内置简体中文，而 8 个内建编辑器均为英文硬编码，Crux 采用「当下轻量覆盖、未来零改动切 Fork」的双轨扩展契约：

1. **资源与引擎解耦（`resources/open-artifact/i18n/`）**：
   - 词典按命名空间独立存放于 `zh-CN/{common,design,docs,slides,whiteboard}.json`，统一使用 `exact` + `patterns` 标准结构，未来切换至 Fork 源码原生 i18n 时可直接复用全部语料。
   - `overlay-runtime.js` 严格跳过 `contenteditable`、`.ProseMirror`、`.tiptap`、代码块、输入框值及预览画布 iframe，仅翻译编辑器 Chrome 控件的文本与 `title`/`aria-label`/`placeholder`/`data-tooltip`。
2. **构建期来源与模式协商（`scripts/prepare-open-artifact-runtime.mjs`）**：
   - `CRUX_OPEN_ARTIFACT_SOURCE_DIR`：指向团队自研 Fork 编译出的自定义包目录（不设置时默认消费 `node_modules/@open-artifact/cli`）。
   - `CRUX_OPEN_ARTIFACT_LOCALE_MODE`（`auto` | `overlay` | `native` | `off`，默认 `auto`）：若 Fork 包在 `package.json` 声明 `cruxNativeLocales: ["zh-CN"]` 或在根目录提供 `crux-runtime.json` 声明 `nativeLocales`，`auto` 自动切换 `mode: "native"` 并跳过外挂脚本注入。
   - 产物信息与 SHA-256 指纹写入 `out/open-artifact/runtime-manifest.json`（`schemaVersion: 2`）。
3. **运行期覆盖与缓存自愈（`src/main/services/open-artifact/runtime.ts`）**：
   - 支持 `CRUX_OPEN_ARTIFACT_RUNTIME_DIR` 环境变量在开发联调 Fork 时直接指向本地自定义运行态。
   - 启动守护进程前按 `runtime-manifest.json` 的 `localization.fingerprint` 比对并自动刷新 `<userData>/open-artifact/runtime/<version>` 缓存副本，避免旧版本未汉化缓存残留。
