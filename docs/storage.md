# crux 数据与清理

## 找到数据

桌面启动时先确定数据根目录，再启动界面、后台和工作线程。路径由 [storage-paths.ts](../src/main/platform/storage-paths.ts) 解析。Windows 新配置使用以下位置。

| 用途 | 位置 |
| --- | --- |
| 正式版 | `%LOCALAPPDATA%\crux\profiles\production\default` |
| 本机工程绑定身份 | `%LOCALAPPDATA%\crux\installation.json` |
| 开发版 | `%LOCALAPPDATA%\crux\profiles\development\<工作副本摘要>` |
| 本地团队服务 | `%LOCALAPPDATA%\crux\team-service` |
| 工程专属数据库和绑定 | `<工程根>\.trellis\.panel\runtime` |
| 临时指令和构建占用标记 | `%TEMP%\crux` |

工作副本摘要取真实目录路径转小写后的 SHA-256 前 16 位。移动工作副本会改变摘要。显式指定的数据根优先，手动配置时应为每个实例选择独立绝对路径。

旧版用户先检查 `%APPDATA%\crux`。已有当前环境的新配置时继续使用它。旧目录同时包含两个环境时，正式版沿用旧目录，开发版使用独立目录。仅有开发版历史时，先核对租约中的安装标识，再由界面启动器绑定工作副本。其他工作副本使用自己的目录。程序不会合并或删除两份配置。

## 桌面数据根

| 相对路径 | 内容和保留规则 |
| --- | --- |
| `settings.json`、`acp/`、`team-platform/`、`creations/` | 设置、会话历史、离线命令和本地作品。关闭相关进程后整体备份 |
| `task-worktrees/`、`task-execution-sessions/` | 任务工作副本和执行记录。可能包含未提交修改，交给对应任务管理 |
| `state/<环境>/desktop-startup.json` | 最近一次桌面启动结果、错误码和可用的启动耗时，最多 1 KiB。读取失败时保留原件 |
| `daemon-v1/<环境>/` | 后台身份、租约、会话数据库、浏览器会话和恢复状态。禁止按目录年龄批量删除 |
| `state/<环境>/projects/<摘要>/activity.jsonl` | 工程状态变更，按规范根和绑定身份分区，每个文件上限 2 MiB。旧根目录的 `activity.jsonl` 保留原样 |
| `logs/<环境>/daemon.log.json` | 最近 500 条后台事件。缺失时从原后台目录续读。内容损坏时保留原件，改用同目录的 `daemon.log.recovery.json` |
| `plugins/<环境>/<项目身份摘要>.json` | [通知插件授权](plugin-sdk.md)和已固定的包内容。关闭插件时替换为停用标记。项目移动、重建或切换环境后需要重新授权 |
| `logs/<环境>/extensions.json` | 最近一次后台运行的扩展统计，最多 32 条。读取上限 32 KiB，损坏或检测到其他写入者时保留原件，停止本次运行的诊断写入 |
| `logs/<环境>/zcode/<摘要>/` | 适配器连接计时和最近一次故障快照，按会话与连接代次隔离 |
| `cache/<环境>/zcode/` | 可重建的适配器启动缓存和准备结果 |
| `cache/<环境>/v8/` | 可再生成的编译缓存。清理超过 14 天的文件，总量超过 64 MiB 时按修改时间从旧到新收缩至 48 MiB 以内 |
| `cache/<环境>/models-dev.json` | 模型目录缓存。已有根目录同名文件时沿用原文件 |
| `cache/<环境>/acp-verification-v1.json` | 最近 64 个启动配置的握手时间与结果。仅供查看，不能替代实际连接检查 |
| `daemon-v1/<环境>/driver-catalog-cache/` | 各引擎上次获取的模型和配置选项，供离线查看和选择 |
| `access-token.protected` | 系统加密的长期令牌。与系统用户和加密上下文一起保护，复制文件不保证能在其他电脑解密 |
| `access-endpoint.json`、`access-token` | 本地端点和受限客户端凭据。关闭服务后客户端授权失效，详情见[接入协议](access-protocol.md) |

环境名为 `development` 或 `production`。工程切换时重建活动基线。旧记录缺少可靠工程归属时不计入任何项目的报表。

在设置中勾选「模型目录缓存」并确认清理后，应用会删除当前使用的 `models-dev.json` 和当前环境下各引擎的模型目录缓存。离线时可能无法再选择原有模型，联网后可重新获取。

`driver-catalog-cache/` 只统计和清理直属的独立普通文件。文件名须为 64 位小写十六进制摘要加 `.json`，大小不超过 512 KiB，内容须包含版本号 `1` 或 `2`、非空的 `instanceId` 和 `driverKind` 字符串以及 `descriptor.models` 数组。保留 `recent-slots.json`、子目录、链接和无法确认归属的文件。

每个任务执行会话占用一个同名 JSON 文件，上限 64 MiB。恢复时核对文件名、文件身份和内容结构。遇到破损、未知字段、硬链接或未完成的写入时保留原件，发出 `CRUX_SESSION_PRESERVED`，本次启动跳过工作树回收。重启前仍在准备、运行或排队的有效会话会记录为已停止。更新和删除前再次核对文件版本，落盘成功后才更新内存并通知界面。

已确认删除但暂时占用的工作树移动到 `task-worktrees/.trash/<编号>/tree`，同级 `owner.json` 记录原目录和文件系统身份。移动失败时保留原路径，不安排对原路径的延迟删除。没有归属标记的旧目录需要人工核对。

恢复日志也无法读取、目标被重定向或写入时发现其他进程改动了日志，后台会发出 `CRUX_DAEMON_LOG_UNAVAILABLE` 警告。此时本次运行的新事件只保留在内存中。排查时先导出当前诊断事件，停止后台，备份原日志与恢复日志，再检查目录权限和文件归属。

## 团队数据库

服务启动和备份共用 [data-directory.mts](../packages/team-service/src/data-directory.mts)。`TEAM_DATA_DIR` 必须是 Git 工作区外的绝对路径。内网部署需显式配置。默认位置和平台差异见[团队协作](team-collaboration.md#persistent-data)。

若发现原库，先停止原服务，确认原来的部署目录、数据库和正文文件属于同一实例。原库已在工作区外时，把 `TEAM_DATA_DIR` 指向该目录。原库位于工作区内时，停服后将整个目录复制到专用的外部位置，保留原件。启动前核对文件摘要，启动后核对已有账号、工作区和材料。切换前后只运行一个写入实例。备份及恢复步骤见[团队服务](../packages/team-service/README.md#backup-and-restore)。

## 清理工作副本

| 目录 | 写入方和保留规则 |
| --- | --- |
| `out/` | 开发命令和开发资源准备脚本。`daemon-native/<摘要>/` 保存一对 Windows 原生程序，两个文件校验完成后才更新 `manifest.json` |
| `dist/desktop/<编号>/out/` | 单次生产构建或打包独占。`owner.json` 核验目录归属，`manifest.json` 保存文件数量和内容摘要。上一级的 `current.json` 仅在成功后原子更新 |
| `release/<编号>/` | 该次打包生成的目录版和安装包。清理命令不删除交付物 |
| `node_modules/.cache/` | 构建工具链和依赖缓存。删除缓存可能触发重新下载或编译 |
| `packages/team-service/dist/`、`packages/team-web/dist/` | 团队服务和 Web 的独立构建输出 |

```sh
npm run clean:local -- --dry-run
npm run clean:local
npm run clean:builds -- --dry-run
npm run clean:builds
npm run clean:all -- --dry-run
```

`clean:local` 只回收已退出进程创建、归属可验证且至少保留 24 小时的指令目录。`--temp-all` 仅跳过时间限制。陌生文件、链接、标记不符或进程状态不明时保留。

`clean:builds` 只回收创建满 24 小时、创建进程已退出且归属可核实的非当前生产构建，以及满 24 小时且内容摘要匹配的非当前开发原生版本。已发布构建须通过文件摘要校验。身份未知或存在额外文件的原生目录保留。

`clean:all` 还会移除当前副本的 `out/`、两个团队包的 `dist/` 和可核实归属的生产构建，包含当前构建。执行任一构建清理前先退出开发窗口、后台、团队服务和构建任务。占用保护依赖同一系统临时目录中的进程标记，无法覆盖使用不同临时目录的进程或自行启动的外部程序。命令不清理 `release/`、依赖缓存、业务数据或工程工作树。

界面启动器、控制和维护进程在退出时尝试回收自己的临时会话目录。异常中断后，后台或界面启动时仅补清创建超过 10 分钟、身份标记与目录匹配且所属进程已退出的目录。旧版无标记目录需人工核实。
