# 日志与观测

| 诊断信息 | 写入入口 | 约束 |
| --- | --- | --- |
| daemon 生命周期与传输故障 | [DaemonLog](../../../src/main/daemon/log.ts) | 只写允许的事件码、毫秒时间和单调序号。当前文件最多保留 500 条，读取返回独立副本。客户端根据 `resetRequired` 处理失效游标 |
| 工程中的任务与 Agent 活动 | [观测服务](../../../src/main/services/observability/service.ts) 与[存储规则](database.md) | 先确定工程绑定与采集状态。按作用域查询，用事件与回执证明实际执行进度 |
| 团队 HTTP 服务故障 | [服务入口](../../../packages/team-service/src/index.ts) | 日志由 `config.logger` 控制。保留请求日志关闭设置和敏感头脱敏规则。客户端错误信封由[服务错误模块](../../../packages/team-service/src/errors.ts)映射 |
| 本机诊断与警告 | 所属服务在错误发生处发出带稳定 `code` 的进程警告 | 记录可定位的操作与原因，不写凭据或私人会话正文。[本地协作存储](../../../src/main/services/crux/store.ts) |

进程间错误使用对应协议传递。收到请求、命令获准、实际执行及产物持久化是不同事件。查询旧活动时保留缺失记录、回执不确定和重置状态。
