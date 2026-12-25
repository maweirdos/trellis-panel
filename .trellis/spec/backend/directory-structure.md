# 后端目录

| 代码放在哪里 | 负责什么 |
| --- | --- |
| [src/main/platform](../../../src/main/platform/) | 主进程和后台共享的文件、进程、环境、路径与错误处理。只引用本层、共享契约和平台依赖，不加载 Electron 或业务服务。 |
| [src/shared/contracts](../../../src/shared/contracts/) | 跨宿主的工程活动、事件来源、文档类型和会话头契约。文档校验使用 `documentMaterialKinds`，开发需求用 `developmentPrdKind`，保留历史存储和传输值。 |
| [packages/workspace-ui/src](../../../packages/workspace-ui/src/) | 工作区宿主接口、键盘层、共享视图和样式。仅依赖本包、共享契约和前端依赖。团队 Web 使用 `@/hosts/web/state` 与 `@/hosts/web/workspace` 装配工作区。 |
| [src/shared](../../../src/shared/) | 桌面两侧使用的通道、请求和返回值契约，以及桌面、团队服务和 Web 共用的领域类型。通道名集中在 [ipc-channels.ts](../../../src/shared/ipc-channels.ts)。 |
| [src/preload](../../../src/preload/) 与 [src/main/ipc](../../../src/main/ipc/) | preload 暴露窗口可调用的方法。主进程在域 handler 中接收调用，再交给领域服务。注册方式见 [API 模块](./api-module.md)。 |
| [src/main/services](../../../src/main/services/) | 按业务域组织桌面服务和供 daemon 使用的实现。已有域内沿用现有文件划分，例如观测域包含 `service.ts`、`observation-worker.ts` 和 `store-core.ts`。[观测域](../../../src/main/services/observability/) |
| [src/main/daemon/runtime](../../../src/main/daemon/runtime/) | 组装 daemon 拥有的运行时。例如会话运行时将自己的数据目录传给[会话持久化模块](../../../src/main/services/conversation/persistence/database.ts)。 |
| [packages/team-service/src](../../../packages/team-service/src/) | 团队 HTTP 服务、业务域和数据库 worker。路由通过存储客户端派发操作，表结构和迁移由团队服务维护。 |

`services/` 内仅 `daemon-client/`、`gui-lifecycle.ts` 和 `daemon-lifecycle-dialog.ts` 可以直接依赖 `daemon/`。其他服务使用客户端或由后台装配时提供的接口。集成任务通过 `IntegrationJobLedger` 和 `IntegrationJobScheduler` 访问已授权的账本和调度器。新增依赖先运行 `npm run check:architecture`，类型导入也受限制。

`platform/extension-host.ts` 只负责版本、依赖、激活与清理。连接器实现归 `services/integrations/providers/`，后台方法与状态文件映射归 `daemon/provider-contributions.ts`。跨进程契约见[集成规范](integrations.md)与[后台装配规范](integration-daemon.md)。

`NativeTaskPreparationAuthority` 由已认证的调度入口构造，异步执行保留最初的操作者与工作区授权。不得从请求正文恢复 `assertProduct` 或 `assertOperation`。私有会话的读取和事件投递共用 `services/private-conversations/private-acp-scope.ts`，同时核实工程根、会话、对话和创建人。

新增桌面邻位 worker 时，将入口和输出名登记在 [electron.vite.config.ts](../../../electron.vite.config.ts) 的 `WORKER_TARGETS` 中。使用 [desktopOutput](../../../scripts/desktop-output.mts) 选择的输出根下的 `main/`。[打包配置](../../../electron-builder.yml) 将本次构建的 `main/*-worker.js` 映射到 `app.asar.unpacked/out/main/`，[neighborWorkerFile](../../../src/main/services/worker-path.ts) 定位实际文件。团队服务使用[自己的构建入口](../../../packages/team-service/build.mjs)，其存储 worker 输出到该包的 `dist/store-worker.mjs`。

任务执行会话由 `services/task-execution/session-store.ts` 持有。会话记录只能在验证文件归属和版本后替换，写入成功后才能更新内存和广播。不认识的记录保留，禁止据此推断工作树已无所有者。延迟清理只处理 `worktree-retirement.ts` 创建且身份未变的回收目录。

`orphan-reconciler.ts` 负责孤儿会话查询与去重。目录无法核实、线程已归档、后台不可用或机器人成为执行方时保留记录。收到明确的 `E_NOT_FOUND` 后，在会话锁内和工作树检查后复核同一会话实例、线程及目录物理身份。后台关停期间禁止继续回收。

独立 Node 运行时的版本和摘要由 `platform/node-runtime-release.json` 声明，`platform/managed-node.ts` 负责验证。`services/plugins/` 只引用平台、共享契约和固定 worker 解析器。通知授权和消息交付分别由插件宿主及集成服务处理。插件进程入口不能从环境变量或项目内容选择。
