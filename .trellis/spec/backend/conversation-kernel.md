# Crux 会话内核

## 适用范围

Crux 原生会话命令、队列、快照和引擎调用由 daemon 持有。主窗口和 preload 按 `src/main/ipc/conversation.ts` 与 `src/shared/daemon-runtime.ts` 暴露显式操作。SQLite 的会话、事件、命令回执和派发尝试存于 `conversation-v2`。

## 调用契约

- `conversationApply({ cwd, command })` 提交 `ConversationThreadCommand`。桌面传稳定的 `command.commandId` UUID，daemon 校验它和外层传输的 `commandId` 一致。查此次命令用 `conversationThreadCommand({ cwd, threadId, commandId })`。
- `conversationRead(threadId, cwd, task?, observationId?)` 返回线程、近期运行、消息、工作项、待处理请求、队列暂停状态和游标。`conversationEventDelta({ cwd, threadId, cursor, limit }, observationId?)` 返回 `events` 或 `reset`。历史补页用 `conversationHistory({ cwd, threadId, cursor, limit })`。两个分页入口使用 `CONVERSATION_READ_PAGE_LIMIT`。
- `onConversationActivity(callback)` 只传当前订阅 UUID。`conversationObservedDelta(observationId, cursor)` 在原连接补读，`conversationReleaseObservation(observationId)` 释放订阅。`observe` 模式仅在主进程和 daemon 之间使用。
- `conversationDrivers(cwd)` 读取登记。`conversationDescribeDriver({ cwd, instanceId })` 显式查询该实例的原生目录。描述包含实际模型、配置指纹、能力依据与观测时间。
- 驱动控制使用具名参数。`interruptTurn`、`steerTurn` 绑定 `nativeThreadId` 和 `turnId`。`respondToRuntimeRequest` 还绑定 daemon 查得的 `nativeRequestId`。`startTurn` 的宿主上下文带原 `requestId` 和 `assertCurrent`。

## 状态与归属

- 同一事务写有效事件、投影、回执和待派发项。派发尝试在外部输入前持久化。失去输入回执、回合结算写入失败或退出未确认时，按原命令保留待核对状态及已观察的证据。
- 只读列表、正文、历史和回执查询使用新库。在已关闭的线程或同代缓存上浏览均无需引擎调用。游标绑定 `storageId`、`threadId` 和 `sequence`。请求过期投影和增量事件在同一事务提交。
- 只有可信主窗口的个人工作目录和当前工程会话可以订阅，最多 8 个读取身份。提示按原窗口文档、账号、工程代次、物理目录、连接、工作区授权和线程校验。读取前后复查归属。团队任务、历史工程、旧版后台和超额订阅沿用普通读取。
- 提示合并后先只读事件序号，推进时才通知对应主窗口。每线程串行补读。活动或待审批时保留 450 毫秒轮询，空闲时保留 5 秒轮询。审批到期独立于网络读取。只读通知不能启动续接、重放命令、重新授权或改变已读状态。
- 未打开且没有待处理工作的会话按最近使用时间回收，最多缓存 4 个，估算总量 24 MiB、单个 12 MiB，空闲 5 分钟或压力下释放。超限时按原历史游标缩减到近期内容或重新读取快照。缓存淘汰不更改 daemon 的运行、命令回执和审批记录。
- 停止先暂停此线程队列。引擎确认提交停止之后，仍等对应回合的终态。用户可显式继续队列、启动某个排队项或提交新的普通消息来恢复派发。后台工作和其他线程独立结算。
- 运行请求按线程、回合、代次和请求种类约束。仅当前请求能收到有效审批决定或结构化回答。宿主生成的控制 ID 只用于原驱动连接，原生回合 ID 来自引擎证据。
- 驱动复用检查实例、配置指纹、实际路径和工程范围。配置变化时，原运行和原 Job 保持归属直到可确认收尾。Pi 的 worker 受理、SDK 输入、模型输出和终态使用独立证据，worker 请求键沿用原命令。
- 凡涉及会话工作目录的配置指纹计算、命令准入、Pi 副本串行或驱动派发入口，必须统一经 `effectiveThreadCwd` 解析受管分支 Worktree，禁止直接传入 `authority.cwd`；当已绑定的受管分支工作树目录缺失时必须显式报 `E_CONFLICT` 阻止回落主目录。
- 凡按会话读取上下文交接或派生祖先历史的 SQL 查询，同轮次内必须显式按 `CASE message.role WHEN 'user' THEN 0 ELSE 1 END` 排序，禁止仅依赖 `created_at` 与 `message_id`（同毫秒时间戳下随机或字母序 ID 会将回复排在提问之前）。
- Work 的会话根来自桌面 profile，Code 使用当前登记工程的物理根。普通团队任务通过 `conversationTaskScope` 获取授权范围。Renderer 只提交任务定位符和该次范围标识。主进程绑定原窗口文档，daemon 通过实际团队账号重查成员、处理人、任务创建身份及固定材料，派发时检查原物理目录。
- 附件先进入原草稿，不成为引擎输入。daemon 在受理命令的同一 SQLite 事务认领附件，按当前驱动的能力和大小上限提供内容。提问附件另绑原请求和代次，只允许提供文件的结构化问题认领。
- 思考翻译（`conversationTranslateReasoning`）只接收线程与条目 ID，正文由 daemon 读取，禁止扩成任意提问入口。声明 `textTasks` 的引擎在 `TEXT_TASK_SCOPE` 独立进程中执行：禁用工具、`ephemeral` 不写原生历史、不进入会话投影，逐个排队，最后一项结束后关闭。同一条目的同一正文只调用一次模型：并发请求共用进行中的调用，成功结果在 daemon 内存保留最近 200 条，失败不保留。模型取同一供应来源的轻量型号，没有时沿用原模型。其他引擎使用应用内模型，未配置时返回 `E_UNAVAILABLE`。
- 删除后的命令仍可按原 ID 查询。线程存在未确认发送、活动回合或待派发项时，先通过原回合的控制入口处理。原生订阅清理须确认原线程、驱动和当前归属；回执未确认时保留原删除命令和挂起清理状态。
- `delegate_task` 省略 `isolation` 或选 `shared` 时使用只读子会话。显式 `worktree` 时在原委派事务固定 Git HEAD，按原委派 ID 准备并绑定独立工作树。同仓库的检出操作串行。工作树缺失、被替换或原准备回执待核对时拒绝派发。已授权工程仍是命令与历史的访问范围，子引擎只使用已绑定的实际工作目录。
- 独立工作树的写入登记归原 Windows Job 代次。引擎须确认原目录、`workspaceWrite`、无外部写入根、禁用网络和 TEMP、`never` 审批，然后才能接收子回合。原进程清理未确认时保留登记。重开读取同一子线程及其工作树绑定，无需启动引擎。项目侧栏可以查看已验证的工作树，不从委派关系获得 Git 写入或启动权限。
- Git 准备在占用父工作树前持久写入原命令、所有者、登记令牌和固定副本身份。daemon 重启时清理原准备。确认未启动时只释放原登记。已经派发时必须核对原 Job，缺少可验证子目录时保留待核对状态。所有者索引遇到 Windows 文件占用时可写入独立的启动登记，读取时只接受与原启动 ID、nonce、命令摘要相符的记录。

## 错误与恢复

| 条件 | 结果 |
| --- | --- |
| 原 ID 和同一载荷重查 | 原命令回执 |
| 同一 ID 改载荷 | `E_CONFLICT` |
| 回执对应另一线程 | 空回执 |
| 旧存储、错线程或无法续接的事件游标 | `reset` 和当前快照 |
| 普通读取的有效游标已到最新序号且没有待核对终态 | 返回空事件页并保持游标 |
| 只读提示不可用、连接中断 | 退回普通读取，禁止补发执行命令 |
| 订阅失权、原项目或账号身份改变 | 停止原读取并清除旧投影 |
| 未确认输入或终态未写入 | `pending-reconciliation` |
| 已过期请求、能力缺失 | 拒绝本次控制，保留原运行状态 |

## 操作实例

同一命令提交两次时，两次返回同一个 runId，SQLite 只有一条用户消息。原生回合已结束而 SQLite 结算失败时，界面使用原 ID 展示待核对。确认停止的 RPC 回执到达后，仍等待对应回合终态。

## 验证

使用真实桌面和已授权模型核对首条消息、续聊、重开和实际引擎输出。用隔离进程控制输入、回执、结算、读取与关闭的故障时点。核对发送次数、无效请求、游标重置、审批变更、配置切换和原进程回收。临时探针和证据保存于操作系统 TEMP。

在隔离 profile 中验证密集通知、同一游标重复读取、撤权、断连、后台切回、过期审批和连续切换。对比长历史的行序、补丁计数、选区、阅读位置和帧时间。执行[桌面生产检查](quality.md)。

## 恢复入口

连接中断后用 `conversationThreadCommand` 查询原 ID，再沿同代游标补齐。明确拒收后可让用户重新提交完整草稿。后台重启必须停留在原待核对记录或持久暂停队列，直至有对应的确认或用户操作。

禁止把提示序号当作已应用游标。只在对应事件按序合入或完整快照替换后推进渲染端游标。

## 持久引擎配置身份

同一受保护的 daemon 状态目录使用同一个 `conversation-driver-fingerprint.v1` 密钥计算引擎配置指纹。把指纹写入新库，密钥留在 daemon。配置、凭据身份或物理工程变化时拒绝复用原绑定。损坏或被重定向的密钥阻止准入，不重新生成。纯读取无需启动引擎。

`conversation_v2_native_bindings.acp_protocol_version` 为可空整数，ACP 写入真实协商值 `1` 或 `2`，其他驱动写 `NULL`；`continuation_key` 记录同存储或同后端续接域指纹（由 daemon HMAC 密钥签名）。旧库自动补齐可空列。同 ACP 实例恢复时按实例、原生会话与协商版本（仅原本限定 v2 的 `local-*` 按旧规则兼容缺版本记录）核对：同一续接域先尝试原生恢复，会话丢失或损坏（不含占用、鉴权、限流与网络错误）以及跨实例、协议升级或配置漂移场景，按 `ProviderSessionTransitionPolicy` 自动在全新原生会话带入结构化历史继续；严格操作（如压缩或委派回送）仍拒绝跨配置与跨版本恢复。ZCode 进程只绑定一个原生会话，恢复建链需要新原生会话时须先确认无在途回合、待审批请求与同进程共享会话，再关闭旧进程并重开后创建新会话。

`runtime.conversationDrivers` 返回 `instanceId`、`driverKind`、显示名与 `taskAccess`。普通讨论要求 `ordinaryTaskAccess`，只读规划要求 `planningAccess`，托管执行要求 `executionAccess` 和 `executionAdapterVersion`。受控目录只可在授权的空目录内按用途查询。设置中的安装、握手、角色和选模均不能改变这些权限。

`runtime-request.respond` 的审批选项带原始 `optionId` 时，检查回合、请求、代次及唯一的 `decision` 和 `optionId` 组合。缺失、重复或不匹配均拒绝。引擎提供的永久许可不写成宿主自动批准规则。对照验证同类多选项、过期请求、跨会话回复与取消。

## Code 本地任务关联

**适用范围**。Code 输入框的加号列出、绑定和打开当前物理工程的 Trellis 任务。关联保存在当前桌面 profile，供原会话查询。

**接口**。`conversation:codeTaskAction` 使用 `codeTaskActionSchema`。`list` 接受 `cwd`。`status` 接受 `cwd`、`threadId` 和可选 `commandId`。`bind` 还要求 `commandId`、`taskDir`、`taskRef` 和 `taskIdentity`。

**身份**。主进程捕获窗口文档、选中工程代次和物理根身份。`list` 仅读取当前根内的活跃任务。`bind` 先取得原线程的授权快照，再核对原任务目录身份及 `task.json` 身份。新草稿把预选提交到独立的草稿元数据，首条消息收到匹配回执后才向已受理线程写关联。发送载荷只含消息及其显式上下文。

**校验与错误**。不同根返回拒绝。窗口、工程代次、物理根或任务身份变化时停止操作。已有不同目标返回冲突。原命令回执使用 `status` 按原 `commandId` 查询。

**场景**。空工程返回空列表。已关联时查询返回原任务。任务目录被替换时，即使目录名与标题一致也按身份冲突处理。

**验证**。隔离检查空草稿、首条消息受理顺序、同工程同名任务、外部根、异步读取期间工程切换，以及复核原命令。断言一个会话只有一份关联，打开原任务和查询回执时没有新增发送。

**写入守卫**。传给 `writeRevision` 的守卫在授权丢失时抛出错误。仅返回布尔值会让写入继续。
