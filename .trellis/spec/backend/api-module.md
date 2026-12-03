# 后端 API 模块

## 桌面 IPC

以观测查询为例，增加或修改一个可从窗口调用的操作时，沿这条路径核对请求、返回值和权限范围。

| 位置 | 调用与职责 |
| --- | --- |
| [共享通道](../../../src/shared/ipc-channels.ts)和[请求契约](../../../src/shared/observability/store.ts) | `ipcInvoke.observation.query` 标识调用。请求携带工作区范围和分页参数，`limit` 为 1 到 100。 |
| [preload](../../../src/preload/index.ts) | `window.trellis.observationQuery(scope, request)` 通过 `ipcRenderer.invoke` 调用共享通道，返回 `Promise<ObservationQuerySuccess \| IpcFail>`。 |
| [IPC 注册](../../../src/main/ipc/index.ts)和[观测 handler](../../../src/main/ipc/observability.ts) | `registerObservationIpc()` 通过 `handle(ipcInvoke.observation.query, ...)` 把原始参数交给 `queryObservations`。新通道沿用[IPC 注册和错误约定](./ipc-conventions.md)。 |
| [业务服务](../../../src/main/services/observability/service.ts) | 校验 `scope`、`request` 和当前绑定的工作区。非法参数返回 `ipcFail(IpcErrorCode.InvalidArg, ...)`。参数有效但未初始化时返回空页及真实健康状态。有绑定时向 worker 发请求。 |
| [观测 worker](../../../src/main/services/observability/observation-worker.ts)和[存储](../../../src/main/services/observability/store-core.ts) | worker 分派操作，存储模块持有连接、执行 SQL 并产生结果。窗口只收可序列化的结果。 |

## 团队服务 HTTP

团队项目列表通过 Fastify 的 `GET /api/projects` 提供。[服务入口](../../../packages/team-service/src/index.ts) 打开 `TeamStore` 并注册路由，[路由](../../../packages/team-service/src/routes.ts) 经认证后把调用者身份和查询参数交给 `projects` 操作。[存储客户端](../../../packages/team-service/src/store-client.ts) 将请求发送给 worker。[TeamStoreCore](../../../packages/team-service/src/store-core.ts) 在读取项目时校验身份、成员关系和分页范围。

修改团队接口时同时核对[共享契约](../../../src/shared/team-platform.ts)、路由和 worker 操作对应的输入输出。涉及命令重试或分页时遵守[后端数据操作](./api-patterns.md)。
