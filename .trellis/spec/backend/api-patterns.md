# 后端数据操作

## 团队命令与重试

团队项目创建从 `POST /api/projects` 进入 `createProject`。路由负责转交请求，存储模块负责校验输入、检查权限、执行业务写入并保存回执。[HTTP 路由](../../../packages/team-service/src/routes.ts) · [TeamStoreCore](../../../packages/team-service/src/store-core.ts)

- 接入 `mutation` / `mutationFor` 的命令，在同一个 `BEGIN IMMEDIATE` 事务里校验当前权限、检查原回执、执行变更并写回执。同一用户以原 `commandId` 重发相同请求时，按原回执返回 `duplicate`。同一标识对应不同操作或请求摘要时，返回 `COMMAND_CONFLICT`。
- worker 写请求超时或退出后，客户端可能得到 `ACKNOWLEDGEMENT_UNKNOWN`。调用者保留原命令标识，用它查询或重试。新的命令标识可能使已经提交的操作再执行一次。[存储客户端](../../../packages/team-service/src/store-client.ts)
- 存储内部使用参数化 SQL。需要一起提交的步骤共用事务，错误交给事务边界处理。桌面和 daemon 的存储示例见[数据库规范](./database.md)。

## 团队项目列表

`GET /api/projects` 通过 `teamPageInputSchema` 校验查询，按成员身份和 `projectId` 排序键读取。首次读取使用初始位置，后续把服务签发的游标原样传回。`listAfter` 校验签名、实例、epoch、身份、权限版本和查询范围。游标过期或属于其他范围时返回 HTTP 409 / `CURSOR_CONFLICT`，客户端重新读取首页。[读取和分页实现](../../../packages/team-service/src/store-core.ts)

## 带凭据的外部请求

桌面 WeKnora 连接使用 Electron 的 `net.fetch`，以继承 Chromium 的系统代理和证书处理。该连接为带 API Key 的请求设置 `redirect: 'error'`，并限制响应大小和等待时间。其他集成复用对应 provider 的传输实现。[WeKnora 请求](../../../src/main/services/integrations/providers/weknora.ts)
