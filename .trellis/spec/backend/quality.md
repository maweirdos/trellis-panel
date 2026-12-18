# 后端依赖与验证

| 调用方 | 引用方式 | 解析入口 |
| --- | --- | --- |
| Electron 主进程、preload、共享领域 | 使用 `@main/*`、`@preload/*`、`@shared/*`、`@kb-engine` 路径别名（仅被 Node 脚本/构建配置直接执行的 `platform/` 等运行入口保留相对路径） | [Node 类型配置](../../../tsconfig.node.json)、[桌面构建配置](../../../electron.vite.config.ts)、[IPC 注册器](../../../src/main/ipc/registry.ts) |
| 桌面 React 界面 | 从 `@/*`、`@shared/*`、`@workspace/*` 引用模块，通过 preload 调用宿主能力 | [渲染层类型配置](../../../tsconfig.web.json)、[桌面构建配置](../../../electron.vite.config.ts) |
| 团队服务端 & 团队 Web | 分别使用 `@team-service/*`、`@team-web/*` 与 `@shared/*` / `@/*` / `@workspace/*` / `@kb-engine` | [服务端构建](../../../packages/team-service/build.mjs)、[Web 构建配置](../../../packages/team-web/vite.config.ts) |

同步修改适用宿主的 TypeScript 和构建解析配置。存储写入遵循[数据库归属](database.md)，错误和日志分别遵循[错误规则](error-handling.md)与[诊断入口](logging.md)。

后端变更运行根 `npm run typecheck`、`npm run check:standards`、`npm run check:ui` 和 `npm run build`。根类型检查包含 ACP 依赖和架构检查。涉及团队包时在对应包运行 `typecheck` 和 `build`。

行为验证从真实调用入口覆盖正常、边界、拒绝、并发、持久化和清理。临时脚本、夹具与输出放在系统 TEMP；用 `JSON.stringify` 写包含 Windows 路径的 JSON，直接核对实际保存的字节、进程身份和返回错误。原生能力与供应商联通在相应环境验证。[本地验证规则](../../../AGENTS.md)
