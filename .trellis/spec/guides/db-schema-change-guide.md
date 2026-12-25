# 数据库结构变更

从[数据库与进程对照](../backend/database.md)找到文件和所有读写方。`CREATE TABLE IF NOT EXISTS` 会跳过已有表。改动列定义时，新库需要更新建表语句，旧库需要相应的迁移。

| 改动位置 | 新库和已有库分别走哪里 |
| --- | --- |
| 团队服务 | [store-schema.ts](../../../packages/team-service/src/store-schema.ts) 汇总当前建库 SQL 和 `TEAM_SCHEMA_VERSION`。[store-core.ts](../../../packages/team-service/src/store-core.ts) 读取 `PRAGMA user_version`。增加版本时，同时更新新库 DDL 和从受支持旧版本起步的升级分支。每步在事务内完成 SQL、必要的旧行回填和版本递增。已有用户表但版本为 0 的库返回 `FOREIGN_STORE`，未来版本返回 `FUTURE_SCHEMA`。 |
| 项目观测与控制 | [store-core.ts](../../../src/main/services/observability/store-core.ts) 分别维护 `OBS_MIGRATIONS`、`CTRL_MIGRATIONS`，版本键 `dbVersion` 分别在 `schema_meta`、`control_schema_meta` 中。迁移提交后才登记版本，要能处理两步之间中断后的重开。变更基础控制表要一起核对[本地任务](../../../src/main/services/local-task/control-store.ts)、[workflow](../../../src/main/services/workflow-control/core.ts) 和[任务会话](../../../src/main/services/task-conversations/lib/store.ts) 的独立打开路径。 |
| daemon 会话 | [schema.ts](../../../src/main/services/conversation/persistence/schema.ts) 定义 `CONVERSATION_DDL`。在 [openConversationDatabase](../../../src/main/services/conversation/persistence/database.ts) 中维护支持的版本、旧表补列和版本记录。例如先读 `PRAGMA table_info(conversation_v2_projection_threads)`，旧库缺少 `last_visited_sequence` 时才用默认值 0 补列。 |

任务会话还会直接以只读连接检查观测库版本、列和原始摘要。结构不兼容时返回空结果，迁移后要用旧事件验证历史回执仍可读取。[历史回执入口](../../../src/main/services/task-conversations/lib/retained-receipts.ts)

本地任务的 `commitSourceLink` 在同一事务内登记 `source_links`、任务别名并推进 `local_operations` 到 `linked`。中断恢复依赖这三个事实一起可见。[控制库事务](../../../src/main/services/local-task/control-store.ts)

## 本地查验

1. 从生产读写入口追到 SQL 和返回值。新增必填列时，核对新写入、存量行的默认值或回填、读出的类型。修改格式或单位时，连同旧行内的 JSON 和对外契约一起检查。现有 [Python hook](../../../.codex/hooks/observability_emit.py) 直接按列名写入观测事件，写前没有检查 `dbVersion`。改表时要核对已安装 hook 的 INSERT 和计数更新能否一起成功。
2. 在系统 TEMP 的独立目录，通过所属模块的打开入口分别初始化空库、升级带代表性记录的旧库。核对表、索引、原数据和版本键，再关闭并重新打开。未来版本或不兼容文件应按该模块的错误契约保留原数据。
3. 通过相同入口执行一次读和写。在一项关联写入失败时核对所有关联行及计数均已回滚。涉及锁等待、重试或双生产者时，使用两个实际连接验证重复请求和争用。涉及桌面 worker 的打包变更时，用打包产物验证 worker 可加载。[本地验证规则](../../../AGENTS.md)
