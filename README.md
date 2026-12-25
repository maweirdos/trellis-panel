# crux

<p align="center"><img src="resources/brand/icon-128.png" width="64" height="64" alt="crux"></p>

crux 是面向 Windows 的开发工作台。可以从需求和任务进入本地工程，查看项目规范、启动 AI 会话、检查代码变更，并把执行进度和交付材料同步给团队。桌面端、团队服务和团队 Web 可分别构建。

## 快速开始

使用 Windows x64 和 Node.js 24.12 或更高版本。桌面端使用 Electron、React 和 TypeScript。构建原生辅助程序需要 Rust、Cargo 和 Windows 编译工具链。

```sh
npm ci
npm run dev
```

在桌面打开包含 `.trellis/` 的工程可读取任务、工作流、规范和工作区。保留现有工程文件名，确保项目脚本和 AI 工具继续使用同一份资料。

启用团队协作时，在另一个终端执行 `npm run team:local`。启动器安装缺失的团队包依赖，构建并启动服务。打开 `http://127.0.0.1:5441` 或在桌面左下角选择登录。已有团队库时先阅读[数据与清理](docs/storage.md)，确认 `TEAM_DATA_DIR`。

## 常用入口

| 任务 | 操作与说明 |
| --- | --- |
| 协作和交付 | [本机团队协作](docs/team-collaboration.md) · [团队部署](docs/team-deployment.md) · [任务执行](docs/team-task-execution.md) |
| 工程和会话 | [工程归属](docs/workspace-ownership.md) · [工作流会话](docs/workflow-conversation.md) · [集成连接器](docs/integration-connectors.md) |
| 本机应用 | [应用启停和日志](docs/local-app-runtime.md) · [接入协议](docs/access-protocol.md) |
| 开发维护 | [工程架构](docs/architecture.md) · [插件 SDK](docs/plugin-sdk.md) · [目录与备份](docs/storage.md) · [贡献指南](CONTRIBUTING.md) · [界面规范](DESIGN.md) |

## 功能总览

| 场景 | 支持的操作 |
| --- | --- |
| 项目和任务 | 查看概览、看板、列表和归档。打开任务详情，查看关联材料和代码变更。项目脚本管理本地任务生命周期，团队任务由服务核对权限和版本 |
| 工作流 | 查看阶段和执行记录，维护规范、命令、技能和钩子。运行任务时核对固定输入、工作副本和交付物 |
| AI 会话与频道 | 连接本机引擎，查看回复、工具调用和权限请求。派发任务后可在频道查看进度，必要时中止 |
| 知识和文档 | 检索需求、规范、归档与笔记，查看引用来源和版本。通过 MCP 或已配置的知识服务读取材料 |
| 设计与作品 | 阅读 Markdown、Mermaid 和设计材料，编辑画布、白板，选择需要共享的作品版本 |
| 团队协作 | 管理组织、空间、成员和设备，分派任务，查看动态、交付周期、状态流转和报告 |
| 外部协作 | 从 Jira 查询或导入任务，手动流转和评论。通过对应连接器管理 GitLab、飞书等授权和协作入口 |
| 本机开发 | 查看 Git 工作区、暂存区和文件差异，运行项目命令，按授权启动、停止或重启本机应用，查看有界输出 |
| 桌面操作 | 使用托盘、快捷键和命令面板。按 `Ctrl+K` 搜索任务或切换页面 |

## Web 看板（只读）

设置页一键启动本地 HTTP 服务（默认端口 39573）：

- **只读看板**：`GET /` — 自动刷新的团队看板页，可选局域网开放给其他成员查看

## 本地工具接入

在设置中安装或更新 `crux-cli`。`crux-cli notify` 推送通知，`crux-cli open` 打开工作台或指定任务，`crux-cli task-event` 供项目钩子推送生命周期事件。深链使用 `crux://`，请求需要安装令牌。

本地接入服务默认关闭。启用后，`crux-cli app` 通过环回端点查询或管理获准运行的应用。编辑器任务工具使用同一服务。凭据和权限范围见[本机接入协议](docs/access-protocol.md)。

## 构建与验证

`npm run dev` 使用 `out/`。生产构建每次分配独立编号，成功后更新 `dist/desktop/current.json`。目录包和安装包的编号与构建日志一致。验证时使用独立临时副本，先运行 `npm run team:build` 准备团队包。
```bash
npm run team:build # 独立构建团队服务和 Web
npm run build      # 生产构建 → dist/desktop/<编号>/out/
npm run dist:dir   # 便携目录版 → release/<编号>/win-unpacked/
npm run dist       # NSIS 安装包 → release/<编号>/crux-Setup-<version>.exe
npm run typecheck          # 桌面端类型检查（自动先执行 ACP v2 与架构边界校验）
npm run check:acpx         # ACP v2 依赖锁定与防 acpx 回流校验
npm run check:architecture # 双宿主模块边界与静态循环依赖校验
npm run check:ui           # 桌面与团队 Web 静态设计系统及品牌资产校验
npm run check:all          # 一键运行桌面与团队双包的全量静态检查与许可校验
```

## 启动排查

从仓库根执行 `npm run doctor`，查看依赖版本、开发入口、原生组件、最近一次桌面启动、后台交接状态和[扩展运行统计](docs/plugin-sdk.md#诊断)。正式版默认配置使用 `npm run doctor -- --production`。诊断不会启动服务、认领旧目录或清除数据。

```sh
npm run --silent doctor -- --json
npm run doctor -- --verify-build
```

`--verify-build` 额外复核最近成功的生产构建。`ready` 只表示上一次桌面初始化完成，当前开发后台状态用 `npm run daemon:status` 确认。看到 `handoff-failed` 时，先检查原桌面和未完成任务，保留租约文件。详见[数据与清理](docs/storage.md)和[安全问题反馈](SECURITY.md)。

## 本地验证

自有测试代码仅供本地验证，不提交或追踪。遵守根目录 [AGENTS.md](AGENTS.md) 的 local-only 规则；临时脚本、夹具、截图和日志放在 OS TEMP，使用独立临时数据目录并清理自有进程。

代码变更按范围运行 `npm run check:all`（或分别运行 `npm run typecheck`、`npm run build`、`npm run check:acpx`、`npm run check:architecture` 和 `npm run check:ui`）。各子包在自己的目录执行其 `typecheck`、`build` 和 `licenses:check`。需要验证的产品行为与人工验收标准见 `.trellis/spec/`；静态检查不能代替真实原生、供应商或打包环境验收。

## 架构

桌面、daemon、团队服务和 Web 的入口、依赖方向、数据写入方以及文件级依赖图见[工程架构](docs/architecture.md)。跨模块重构的范围与验收条件见[治理任务池](docs/architecture-backlog.md)。

## License

[MIT](LICENSE)
