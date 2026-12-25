# 时间与日期契约

| 用途 | 保存和传输格式 | 实现依据 |
| --- | --- | --- |
| 观测事件、daemon 日志 | Unix 毫秒整数。观测事件按库内 `seq` 翻页，daemon 日志按 `sequence` 翻页 | [观测存储](../../../src/main/services/observability/store-core.ts)、[daemon 日志](../../../src/main/daemon/log.ts) |
| 团队服务的 `sessions` 和 `commands` 表 | SQLite 中的会话与命令时间使用毫秒。对外返回字段由各自 DTO 决定 | [建表定义](../../../packages/team-service/src/store-schema.ts)、[团队协议](../../../src/shared/team-platform.ts) |
| 协作任务的创建、修改、完成时间及评论的创建时间 | 快照保留已有字符串；新记录由 `nowIso()` 生成 UTC ISO 字符串。任务引用的 `taskCreatedAt` 保留来源原值，该值参与持久身份 | [快照 schema](../../../src/shared/crux-schema.ts)、[领域时钟](../../../src/shared/crux-domain/store.ts)、[任务身份](../../../src/shared/team-task-execution.ts) |
| 迭代的起止日期 | `YYYY-MM-DD` 日历日期，检查日期有效且开始日早于或等于结束日 | [迭代校验](../../../src/shared/crux-domain/planning.ts) |

在外部协议适配器处按来源契约转换秒、毫秒或带时区的文本。显示时再格式化。恢复执行、比较旧任务引用或核对已签名内容时保留原字段的单位、精度和序列化形式。变更已有字段格式前，分别验证旧记录的读取、写回和身份匹配。
