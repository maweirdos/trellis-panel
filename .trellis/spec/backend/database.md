# SQLite 存储

桌面、daemon 和团队服务使用 Node 内置的 `node:sqlite`。业务代码通过所属存储模块持有 `DatabaseSync` 连接。改表前先确定哪个进程打开文件、哪些代码也会读写同一个库。

| 数据库 | 文件归属与执行位置 | 连接约束 |
| --- | --- | --- |
| 项目观测 `observations.sqlite` | 当前项目的 `.trellis/.panel/runtime/`。桌面通过 [观测 worker](../../../src/main/services/observability/observation-worker.ts) 打开和迁移，已绑定的 [Python hook](../../../.codex/hooks/observability_emit.py) 也可写事件。 | [观测连接](../../../src/main/services/observability/store-core.ts) 设置 `journal_mode=DELETE`、`synchronous=FULL`、`busy_timeout=2000`（毫秒）。hook 有独立的 5 毫秒等锁预算。 |
| 项目控制 `control.sqlite` | 与观测库同目录，保存任务关联和恢复记录。观测 worker、[本地任务主进程连接](../../../src/main/services/local-task/control-store.ts)、[任务会话连接](../../../src/main/services/task-conversations/lib/store.ts) 和 [workflow 控制 worker](../../../src/main/services/workflow-control/core.ts) 共用基础表定义 `CONTROL_SCHEMA_V1_DDL`。 | `DELETE`、`FULL`。本地任务主进程等锁上限 50 毫秒，观测未启用时也可单独打开控制库。workflow 默认等锁 2000 毫秒，其他 journal 模式会触发 `UNSUPPORTED_JOURNAL`。 |
| daemon 会话 `conversation-v2/conversation.sqlite` | [daemon 会话运行时](../../../src/main/daemon/runtime/conversation.ts) 将自己的数据目录传给 [openConversationDatabase](../../../src/main/services/conversation/persistence/database.ts)。 | `WAL`、`foreign_keys=ON`、`busy_timeout=5000`。版本保存在 `conversation_meta` 表的 `schema_version` 键下。 |
| ACP 历史 `acp/history.sqlite` | [历史服务](../../../src/main/services/acp/history-service.ts) 从桌面 `userData` 派生目录，通过 [历史 worker](../../../src/main/services/acp/history-worker.ts) 访问。 | [历史库](../../../src/main/services/acp/history-core.ts) 使用 `DELETE`、`FULL`，打开后设置 `busy_timeout=2000` 和 `secure_delete=ON`。 |
| 桌面团队同步 `team-platform/team-desktop.sqlite` | [桌面团队服务](../../../src/main/services/team-desktop.ts) 从 `userData` 派生目录。[存储客户端](../../../src/main/services/team-platform/store-client.ts) 持有 `owner.lock` 并通过 worker 写本地连接、命令和同步记录。 | [桌面同步库](../../../src/main/services/team-platform/store-core.ts) 使用 `DELETE`、`FULL`、外键检查和 50 毫秒等锁预算。 |
| 桌面白板 `creations/v2/whiteboards/whiteboards.sqlite` | [创作服务](../../../src/main/services/creations/index.ts) 把 `userData` 传给白板 worker。[白板库](../../../src/main/services/creations/whiteboard-v2-store.ts) 校验目录、数据库和 journal 辅助文件。 | 仅接受 `DELETE` journal，设置 `FULL`、`foreign_keys=ON`、`trusted_schema=OFF` 和 5000 毫秒等锁预算。 |
| 团队服务 `team.sqlite` | [TeamStoreCore](../../../packages/team-service/src/store-core.ts) 在服务数据目录持有 `service.lock`。HTTP 请求通过 [TeamStore](../../../packages/team-service/src/store-client.ts) 进入[专用 worker](../../../packages/team-service/src/store-worker.ts) 的串行队列。 | `DELETE`、`FULL`、`foreign_keys=ON`、`busy_timeout=1000`。[本机启动器](../../../scripts/team-local.mjs) 要求显式传入的 `TEAM_DATA_DIR` 为 Git 工作区外的绝对路径。独立部署的目录设置见[团队服务说明](../../../packages/team-service/README.md#explicit-deployment-configuration)。 |

## SQL 与事务

项目控制库保留历史列名，读取层通过 SQL 别名映射到 `projectTaskId`。任务归档后只在原路径缺失并且候选身份唯一时自动续接。保留 Python hook 的事件字段及原文摘要。

团队服务、独立 CLI 和本机启动器共用 [数据目录解析器](../../../packages/team-service/src/data-directory.mts)。禁止按工作目录拼接默认库。备份先只读核对已有普通文件和 `team_meta.instanceId`，再由存储线程用同一身份打开。缺库、实例不符或目录不合法时中止。恢复只允许写入新的专用目录。

- 用 `db.prepare(sql)` 编译语句，用 `get(...values)` 读一行、`all(...values)` 读多行、`run(...values)` 执行写入。外部输入作为绑定值传入。固定 DDL、PRAGMA 和事务控制使用 `db.exec(...)`。[团队存储实现](../../../packages/team-service/src/store-core.ts)
- 需要一起生效的写入共用一个连接和事务。复用所属模块的同步事务函数，`BEGIN IMMEDIATE` 后执行写入，成功才 `COMMIT`，失败时 `ROLLBACK` 并传出错误。回调中途返回会被事务函数当作成功。已有外层事务时由外层决定提交时机，例如 `ConversationEventStore.append` 通过 `database.isTransaction` 判断。[会话事件写入](../../../src/main/services/conversation/persistence/event-store.ts)
- 时间字段遵守该库及调用方的序列化约定。例如观测事件的 `occurredAtMs` 为 Unix 毫秒整数，会话事件的 `occurred_at` 为文本，领域事件通过 `DateTime.formatIso` 写入。[观测事件](../../../src/shared/observability/schema.ts) · [会话事件](../../../src/main/services/conversation/persistence/event-store.ts)

## 观测事件的两个写入方

桌面和 Python hook 依次从本机数据目录的 `crux`、历史大小写目录和旧安装目录选择已有 `installation.json`。缺失时只有桌面可独占创建。损坏时保留原件，禁止生成替代身份。工程私有目录逐级拒绝重定向。`binding.json` 无效时返回 `rebind_required`，只有明确重新绑定后才能覆盖普通文件。

- Panel 与 hook 都在同一事务中判定配额、按 `eventId` 查重、写 `events` 行并更新 `store_usage` 的条数和字节数。`seq` 是库内单调游标，`injectionId` 关联一次注入的多条记录。两端按相同的稳定序列化规则计算 SHA-256 摘要。[Panel 写入](../../../src/main/services/observability/store-core.ts) · [hook 写入](../../../.codex/hooks/observability_emit.py)
- 遇到已有 `eventId` 时保留首条，计数不变。Panel 比对 `payloadDigest`，相同返回 `duplicate`，不同返回 `conflict` 并记录 `event_id_conflict`。Python hook 对已有 ID 回滚并返回 `False`。
- hook 校验安装标识、项目根目录和采集开关，使用 Python 标准库 `sqlite3.connect(..., uri=True, timeout=0.005, isolation_level=None)` 以 `mode=rw` 打开已有观测库。绑定或文件缺失时跳过。遇锁放弃本次写入并关闭连接，无循环重试。建库、迁移和清理由桌面负责。只有宿主 stdout 写入并 flush 成功后才能记 `context.emitted`。[hook 实现](../../../.codex/hooks/observability_emit.py)
- hook 尝试写入 `assembled`，失败时仍继续输出。stdout 写入或 flush 失败时尽力记录 `output_failed`。独立的 `emitted` 即可证明输出成功。桌面 worker 支持按协议插入观测事件；判断某次注入是否发生要读取实际回执。[Codex 输出入口](../../../.codex/hooks/inject-subagent-context.py) · [回执判定](../../../src/shared/observability/receipt.ts)
- 两个项目库有独立的版本记录、连接和事务。清空或重建观测数据仅操作观测库，更新 `storeEpoch` 使旧游标重新同步。观测库损坏时停写并保留原文件，显式重建时将原文件改名留存。控制库继续保留任务记录。[观测库生命周期](../../../src/main/services/observability/store-core.ts)

更改表、索引、行格式或版本检查时，按[数据库结构变更指南](../guides/db-schema-change-guide.md)验证新建、升级和重新打开。
