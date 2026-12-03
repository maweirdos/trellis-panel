# 后端依赖与验证

| 调用方 | 引用方式 | 解析入口 |
| --- | --- | --- |
| Electron 主进程、preload、共享领域 | 通过相对路径引用项目源码。主进程在 IPC 处理器中使用声明过的通道 | [Node 类型配置](../../../tsconfig.node.json)、[IPC 注册器](../../../src/main/ipc/registry.ts) |
| 桌面 React 界面 | 从 `@shared/` 或合法相对路径读取共享契约，通过 preload 调用宿主能力 | [渲染层类型配置](../../../tsconfig.web.json)、[桌面构建配置](../../../electron.vite.config.ts) |
| 团队 Web | 共享桌面协作界面，浏览器适配器提供 HTTP 实现 | [Web 构建配置](../../../packages/team-web/vite.config.ts) |

同步修改适用宿主的 TypeScript 和构建解析配置。存储写入遵循[数据库归属](database.md)，错误和日志分别遵循[错误规则](error-handling.md)与[诊断入口](logging.md)。

后端变更运行根 `npm run typecheck`、`npm run check:ui` 和 `npm run build`。根类型检查包含 ACP 依赖和架构检查。涉及团队包时在对应包运行 `typecheck` 和 `build`。

行为验证从真实调用入口覆盖正常、边界、拒绝、并发、持久化和清理。临时脚本、夹具与输出放在系统 TEMP；用 `JSON.stringify` 写包含 Windows 路径的 JSON，直接核对实际保存的字节、进程身份和返回错误。原生能力与供应商联通在相应环境验证。[本地验证规则](../../../AGENTS.md)
