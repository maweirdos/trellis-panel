# 日志与观测

| 诊断信息 | 写入入口 | 约束 |
| --- | --- | --- |
| 桌面启动 | `platform/desktop-startup.mts` | `state/<环境>/desktop-startup.json` 最多 1 KiB，仅含版本、时间、阶段结果、协议错误码和单调时钟耗时。保留损坏原件，写入失败不改变启动结果 |
| 工程任务状态变更 | [activity.ts](../../../src/main/services/activity.ts) | `state/<环境>/projects/<摘要>/activity.jsonl` 以 2 MiB 为限，按完整行截断。切换工程或绑定时重建内存基线。损坏行跳过，旧全局记录不参与查询。 |
| daemon 生命周期与传输故障 | [DaemonLog](../../../src/main/daemon/log.ts) | 只写允许的事件码、毫秒时间和单调序号。当前文件最多保留 500 条，读取返回独立副本。客户端根据 `resetRequired` 处理失效游标 |
| 工程中的任务与 Agent 活动 | [观测服务](../../../src/main/services/observability/service.ts) 与[存储规则](database.md) | 先确定工程绑定与采集状态。按作用域查询，用事件与回执证明实际执行进度 |
| 团队 HTTP 服务故障 | [服务入口](../../../packages/team-service/src/index.ts) | 日志由 `config.logger` 控制。保留请求日志关闭设置和敏感头脱敏规则。客户端错误信封由[服务错误模块](../../../packages/team-service/src/errors.ts)映射 |
| 本机诊断与警告 | 所属服务在错误发生处发出带稳定 `code` 的进程警告 | 记录可定位的操作与原因，不写凭据或私人会话正文。[本地协作存储](../../../src/main/services/crux/store.ts) |

进程间错误使用对应协议传递。收到请求、命令获准、实际执行及产物持久化是不同事件。查询旧活动时保留缺失记录、回执不确定和重置状态。

后台从 `profilePaths(root, mode).logs` 读取 `daemon.log.json`，仅在新文件缺失时回读原运行目录。单文件最多读取 128 KiB。只接受声明过的事件码、连续正整数序号和非负毫秒时间。分页游标在保留窗口外时返回 `resetRequired: true`，从最老的可用事件恢复。

当前日志内容无效时保留原件，使用同目录的 `daemon.log.recovery.json`，发出 `CRUX_DAEMON_LOG_RECOVERY`。首次发布文件禁止覆盖其他写入者。续写前核对文件身份、长度和时间戳。目标是链接、写入失败、检测到文件版本变化或恢复文件损坏时停止落盘，保留内存分页，不影响后台命令。该降级规则仅适用于诊断日志，租约、设置和业务回执仍按原持久化约束处理。

HTTP 日志同时遮蔽新旧会话证明头、授权头、Cookie、CSRF 和响应 Cookie。日志中不得保留请求正文、令牌或指令文件内容。

`npm run --silent doctor -- --json` 使用已存在的目录和只读配置解析，禁止创建配置、发起后台控制命令或撤销租约。不得转发原始错误、路径、进程命令行、租约内容或会话正文。`--verify-build` 只检查当前生产构建摘要。退出码 0 表示已执行的检查未发现错误，1 表示检查失败，2 表示参数不支持。

`ExtensionMetrics` 按类型和扩展 ID 统计。`logs/<环境>/extensions.json` 最多保留 32 条，读取上限 32 KiB。只允许版本、采样时间、登记身份、计数、耗时、独立进程峰值 RSS 和固定结果码。失败方法必须匹配当前能力的静态方法清单，禁止保存异常原文。准入拒绝不增加并发。共享进程不得推算单个模块的 RSS。后台每秒合并写入并在退出前刷新，写入失败不阻塞业务。检测到文件身份变化或损坏时保留原件并发出 `CRUX_EXTENSION_METRICS`。
