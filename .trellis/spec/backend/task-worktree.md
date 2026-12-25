# 任务副本与原项目

## 适用范围

本地任务和外部工单使用 `taskExecution` 开发会话。主进程在读取成员目录或写入前核对会话来源、工作区代次和物理目录。继续开发优先恢复已绑定工作树。原地模式使用 `directMembers`，隔离模式使用 `childWorktrees`。

## 接口

| 入口 | 参数 | 成功结果 |
| --- | --- | --- |
| `taskExecution.editor` | `{sessionId, memberKey, action, location?}` | `configured`、`requested`、`folderOpened`、`pathCopied` 或 `canceled`。默认打开任务副本 |
| `taskExecution.readChanges` | `{sessionId, scope}` | 逐仓差异、缺失依据和 `canRevert` |
| `taskExecution.revertTurn` | `sessionId` | 用户确认并复核后返回会话。取消时返回原会话 |
| `appRuntimeTaskPlan` | `{sessionId, memberKey}` | 启动计划、实例和任务引用 |
| `taskExecution.inspectVerification` | `sessionId` | `{revision, observedAt, members}` |
| `taskExecution.recordVerification` | `{sessionId, revision, observedAt, result, route, note}` | 含人工记录的会话 |
| `taskExecution.previewAdoption` | `{sessionId, targets?}` | `{revision, members}` |
| `taskExecution.adoptChanges` | `{sessionId, revision, selected, targets?}` | 含逐仓应用记录的会话 |
| `taskExecution.previewCodeDelivery` | `{sessionId, versionId?, choices?, onlyKey?}` | 逐仓 `CodeDeliveryMember`，包含来源、差异、目标、修订和当前可执行动作 |
| `taskExecution.executeCodeDelivery` | `{sessionId, versionId?, key, choice, revision, action, message?, verification?, reviewUrl?}` | 含 `codeDelivery.choices`、`versionChoices` 和 `records` 的会话 |
| `taskExecution.release` | `{sessionId, pushId, action, ...}` | 当前推送的可用连接、GitLab 或 Jenkins 回执、人工构建部署记录 |
| `appRuntimeTaskGroup` | `{sessionId, action, ...}` | 模块规则、依赖顺序、启动进度、端口冲突、实例及路由核对 |
| `appRuntimeTaskRemote` | `{query, expected, operation}` | 当前团队任务的设备、接收绑定、实例状态与操作记录 |
| `appRuntimeTaskSleep` | `{sessionId, memberKey, integrationId?, referenceIds?}` | `stopped`、`detached`、`retained` |
| `taskExecution.worktreeResources` | `{sessionId, action, revision?, ...}` | 逐仓大小、占用、保护、保留期限和回收状态 |

## 数据约束

- `memberKey` 为 `.` 或已登记的子仓相对路径。渲染端只传成员键。`resolveTaskMember` 复核目录身份与所属 Git 仓库，子仓执行目录须为该仓根目录。
- `scope` 取 `turn`、`cumulative` 或 `uncommitted`。依次比较本轮起止快照、每仓任务起点与当前文件、每仓 HEAD 与当前文件。父仓排除独立子仓。原地多仓仅提供只读比较。
- 服务配置通过 `memberApplications(context)` 解析，启动实例按 `run.snapshot.configRevision` 记录。进程、探针、人工验证结果和请求去向分别保存。`route` 允许 `confirmed`、`unknown`、`unneeded`，`result` 由人选择 `passed` 或 `failed`。
- Jira 预览与执行均读取原连接的工单，复核版本 ID、项目和目标分支。`selected` 只包含预览中可写的仓库键。应用按上次成功的源树计算增量，写入原项目工作目录并保留原索引。写前持久化 `pending`，复核后记为 `applied`，成功撤回记为 `rolled-back`。

### 组合联调

`taskRuntimeNodeId(memberKey, appId)` 标识仓库内的应用。配置中的路径相对该仓库，推荐范围覆盖暂存、工作区、未跟踪、重命名两端和已提交改动。`dependsOn` 声明启动前置项，`impacts` 声明受影响项。缺项、循环和组内重复端口需先处理。队列只在当前主进程内等待，端口空闲后重新读取计划并执行原生确认。重试前先核对已成功节点的实际引用。

跨副本消费需核对两个会话的项目、空间、仓库、提交、干净状态、启动入口、环境及端口归属。引用固定提供方 `runId`。休眠只停止本任务创建且独占的实例，其他情况解绑或保留待核对。页面入口取就绪实例的回环 HTTP 探针源地址。组合入口要求对应监听归属明确，点击时复核 `runId` 和引用。人工请求去向绑定本次实例、依赖和代码，状态变化后重新核对。

模板只传递可移植命令、相对目录、依赖、端口、检查方式和可选 `delivery` 规则。采纳需核对预览摘要及本机命令差异。已开始的组合固定模板修订。新开发会话固定项目提测条件，`delivery` 中每个必需仓库声明 `memberKey`、`mode` 和可选 `environment`。未指定环境时允许可访问的预览，指定环境的审核分支还需确认合入。原有手工提测路径适用于未配置规则的项目。

`changePorts` 要求所选服务均可启动且有完整 `portRewrite`。按节点和原端口生成映射，一次改写本轮监听、就绪探针、入口、热更新和依赖 URL。本机配置与环境文件保持原值。模板支持 `vite`、`pnpm exec vite`、`node node_modules/vite/bin/vite.js` 后接 `--port N` 和可选 `--strictPort`。端口必须与服务声明及 `--port` 绑定一致。固定端口脚本可排队。

`traceRoute` 绑定入口、目标、可选回退实例、路径、代码修订和日志游标。`send` 使用已核对的回环入口发送 GET，`prepare` 生成两分钟内有效的请求标识，`read` 仅读取同次请求之后的日志。接收端访问日志须同时匹配请求标识和实际业务路径。只有目标实例单独命中才记 `confirmed`，仅共享实例命中记 `mismatch`。多处命中、日志不完整、仅探针成功或自动请求未获 2xx 均无法确认。

### 跨设备运行

`src/shared/team-remote-runtime.ts` 约束团队任务 `remote-runtime` 接口。服务端以团队、账号、任务和设备核对权限，`team_runtime_bindings` 保存绑定代次和观察修订，`team_runtime_operations` 按命令 ID 保存操作。发起端只可请求 `inspect`、`start`、`stop`，接收端在本机解析应用、工作副本和已核对的环境。接收绑定每次启动桌面后须重新启用。

请求携带 `generation`、`expectedRevision` 和 `expectedRunId`。实例观察超过两分钟或上次结果未知时先核对。接收端确认后领取，只有首次获准的 `claim` 可执行。领取或回传响应丢失时核对原进程并回传，重复读取不得重启进程。撤权后只展示本机已保存记录。

### 逐仓交付

`src/shared/task-code-delivery.ts` 定义选择和回执。`onlyKey` 仅缩小预览读取范围。执行时主进程重新解析成员、目录、版本、当前树和可执行动作，并要求 `revision` 一致。成员可选择 `local`、`direct`、`review`。显式来源绑定两侧内容修订。目录、提交或修改变化后重新判断来源。

| 动作 | 执行条件与结果 |
| --- | --- |
| `sync` | 显式获取所选远端引用并从实际推送地址核对 `targetHead` 和 `remoteHead`。审核源分支尚不存在时 `remoteHead` 为 `null` |
| `commit` | 仅在私有索引暂存选中文件，命令带 `commitPaths` 和 `expectedTree`。确认取消、混入其他暂存或钩子改写内容时保护原索引 |
| `integrate` | 目标检出、干净且可独占。按精确 `sourceHead` 合入，核对预览树。需要真实合并钩子、仓库策略不兼容或冲突时转 IDE |
| `verify` | 核对选定目录、代码树、运行实例、配置和已知产物。`passed` 须选择 `confirmed` 或 `unneeded`。证据与仓库、来源、轮次、目标及修订关联 |
| `push` | 确认前后检查本轮参与仓库及顺序，再核对远端、工单和证据。直推使用版本分支，审核使用独立源分支。只执行普通推送 |
| `review` | 校验 HTTPS 审核链接所属仓库及已推送源提交。登记链接仅说明发起了审核 |
| `reconcile` | 根据原意图回读。提交核对树和双亲，推送核对远端历史。缺少证据时保留待核对状态 |
| `prepare` | 依据固定目标创建隔离目录与临时分支。后续编辑、运行和验证以 `integrationId` 重新解析物理目录及 Git 身份 |
| `release` | 重新核对临时分支、目标可达性、本机文件和占用后释放隔离目录。独有提交或结果未知时保留 |

写前保存 `pending` 意图，写后按同一个 `id` 保存结果。`batch` 记录发布顺序。外部已完成的提交通过显式同步确认后记 `external`。已接收的历史回执与当前效果分别记录，目标后续前进时核对交付文件的实际差异。

工单回写按连接、实例、工单和工作区隔离，发送前保存 `commandId`、版本、状态和历史依据。响应丢失时只回读评论和流转。远端确认后本地同步失败时重试本地操作。正式流程仍按 `baselineId`、`deliveryId`、`testRunId` 和当前修订核对材料与验收。

### 修复版本和外部回执

主版本使用 `selectedFixVersionId`，其余版本使用 `additionalFixTargets` 固定逐仓映射。附加版本在独立目录按任务首次父链顺序移植选中提交，移植与提交分开确认。每个版本分别记录待恢复操作、修订和推送。旧会话缺少版本 ID 的回执归主版本。提测引用按本轮、版本和成员查找，来源、分支或内容变化后旧核对失效。

`taskExecution.release` 以推送回执 ID 为入口。主进程解析实际推送地址和项目绑定，后台凭证所有者重新鉴权。创建 MR 前保存命令 ID，超时后按原仓库、源分支、提交和目标回读。`releaseHistory` 区分 GitLab、Jenkins 与人工来源。压缩合入和队列重建后核对实际提交树与当前效果。构建和部署分别核对提交、产物、执行编号及环境，测试入口可用性单独记录。

`connections` 为每项 GitLab 和 Jenkins 绑定分别返回 `label`、`accountName`、完整显示名 `name` 和 `binding`。选择器主标签用 `label`，同名时附加账号来源。旧响应缺少独立字段时保留完整名称。绑定名和账号名都可能包含 ` · `，禁止按分隔符拆解。选择和授权始终核对 `binding` 的连接、绑定 ID 与修订。

`jenkinsRead` 携带 `binding` 和可选 `buildNumber`。项目绑定使用 `host[:port]/group/project`，缺少 `shaParameter` 时只读。`jenkinsTrigger.previousId` 必须指向同一推送最新且可触发的核对记录。原生确认前后复查 Jira 目标、实际分支头和作业权限。直推使用目标分支，审核合入后使用已验证等价的合入提交。审核中的源分支部署仅允许明确配置预览的开放请求。

发送前持久化 `commandId`、`jenkinsBranch`、提交和作业绑定。回读期间即使审核已合入也须追踪原分支、命令、队列和构建。相同 SHA 可能对应多次作业，不能用最近一次成功替代原请求。逐推送、平台和 Jenkins 绑定汇总未决状态。其他平台刷新与手工回执不得解除原操作的提测、链接推荐及删除限制。

### 回收

自动回收默认关闭，项目可设置验收后 7、14、30 或 90 天。仅处理已核实归属、验收依据和全部成员状态的 Crux 工作树。运行占用、未决操作、独有内容、Git 锁、受保护目录或活动集成目录阻止回收。按子仓到父仓顺序记录 `pending`、`removing` 和 `removed`，中断后重新核对剩余成员。返修通过 `repairOf` 关联原交付。

## 异常处理

| 条件 | 处理 |
| --- | --- |
| 目录被替换或任务来源失效 | 拒绝对原路径的操作，保留会话 |
| 本轮快照不完整、结束后又有编辑或暂存区变化 | 禁止撤销，提供当前差异 |
| 人工验证期间代码、运行实例或配置变化 | 拒绝保存旧版本结论，重新核对 |
| 原项目分支偏离目标或补丁冲突 | 禁用该仓，其他仓需明确选择 |
| 预览后仓库有变化 | 旧 `revision` 失效，重新预览 |
| 部分写入后中断 | 仅对仍匹配写后指纹的文件撤回，保留待核对记录 |
| 原生确认期间目标前进、运行实例更换或其他成员改变 | 停止对应操作，重新审阅当前版本 |
| 后端已推送，前端取消或失败 | 回读后端接收记录，只续办前端 |
| 触发前明确拒绝或服务不可用且 `outcome=not-admitted` | 记录拒绝，允许重新核对 |
| 触发响应丢失、排队中、运行中或结果未知 | 保留未决，恢复入口只读原作业 |
| 远端实例代次或运行 ID 已变化 | 拒绝旧请求，读取最新实例 |

## 场景

前端 3 个文件和后端 2 个文件分别预览。只选后端时，前端继续待处理。单仓用 `memberKey: '.'`。无 Git 目录可使用 IDE，文件版本由人核对。

## 验收

运行 `npm run check:acpx`、`npm run check:ui`、`npm run typecheck` 和 `npm run build`。在系统 TEMP 构造独立子仓和裸远端，覆盖错分支、应用中断、外部编辑、重试、共享服务停止限制和历史任务清理。用第二个副本模拟目标前进与撤销，验证分支创建、部分交付恢复、钩子、签名及审核分支回读。界面覆盖三主题、三密度、宽窄窗口、键盘、动效中断和减弱动态效果。

团队服务变更另运行 `npm --prefix packages/team-service run typecheck` 和 `npm --prefix packages/team-service run build`。在系统 TEMP 验证两组不同业务数据的同端口启动、错误路由、旧队列恢复、设备撤权和重复领取。以接收实例的实际运行 ID、监听归属和业务返回值核对结果。

## 分支判定

`git apply --check` 在 B00019 和 B00020 都成功时，按补丁可用性选择 B00020 会把改动写错版本。若任务目标是 B00019，须等原项目切到 B00019 并重新预览后才能应用。
