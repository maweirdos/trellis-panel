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
| `daemon-v1/<环境>/` | 后台身份、租约、会话数据库、浏览器会话和恢复状态。禁止按目录年龄批量删除 |
| `state/<环境>/projects/<摘要>/activity.jsonl` | 工程状态变更，按规范根和绑定身份分区，每个文件上限 2 MiB。旧根目录的 `activity.jsonl` 保留原样 |
| `logs/<环境>/daemon.log.json` | 最近 500 条后台事件。新日志缺失时从原后台目录续读 |
| `logs/<环境>/zcode/<摘要>/` | 适配器连接计时和最近一次故障快照，按会话与连接代次隔离 |
| `cache/<环境>/zcode/` | 可重建的适配器启动缓存和准备结果 |
| `cache/<环境>/v8/` | 可再生成的编译缓存。清理超过 14 天的文件，总量超过 64 MiB 时按修改时间从旧到新收缩至 48 MiB 以内 |
| `cache/<环境>/models-dev.json` | 模型目录缓存。已有根目录同名文件时沿用原文件 |
| `access-token.protected` | 系统加密的长期令牌。与系统用户和加密上下文一起保护，复制文件不保证能在其他电脑解密 |
| `access-endpoint.json`、`access-token` | 本地端点和受限客户端凭据。关闭服务后客户端授权失效，详情见[接入协议](access-protocol.md) |

环境名为 `development` 或 `production`。工程切换时重建活动基线。旧记录缺少可靠工程归属时不计入任何项目的报表。

## 团队数据库

服务启动和备份共用 [data-directory.mts](../packages/team-service/src/data-directory.mts)。`TEAM_DATA_DIR` 必须是 Git 工作区外的绝对路径。内网部署需显式配置。默认位置和平台差异见[团队协作](team-collaboration.md#persistent-data)。

若发现原库，先停止原服务，确认原来的部署目录、数据库和正文文件属于同一实例。原库已在工作区外时，把 `TEAM_DATA_DIR` 指向该目录。原库位于工作区内时，停服后将整个目录复制到专用的外部位置，保留原件。启动前核对文件摘要，启动后核对已有账号、工作区和材料。切换前后只运行一个写入实例。备份及恢复步骤见[团队服务](../packages/team-service/README.md#backup-and-restore)。

## 清理工作副本

`out/daemon-native/<摘要>/` 保存同一版本的 Windows 监护程序和通信程序。构建校验两个文件后更新 `manifest.json`，已运行的进程继续使用原目录。不要手动改名或删除旧版本，退出全部相关进程后可用 `clean:all` 统一清理。

```sh
npm run clean:local -- --dry-run
npm run clean:local
npm run clean:all -- --dry-run
```

`clean:local` 只回收已退出进程创建、归属可验证且至少保留 24 小时的指令目录。`--temp-all` 仅跳过时间限制。陌生文件、链接、标记不符或进程状态不明时保留。

`clean:all` 还会清理当前副本的 `out/`、`packages/team-service/dist/`、`packages/team-web/dist/`。先退出开发窗口、后台、团队服务和构建任务。占用保护依赖同一系统临时目录中的进程标记，无法覆盖旧版程序和自行启动的外部进程。命令不清理 `release/`、依赖缓存、业务数据或工程工作树。

界面启动器、控制和维护进程在退出时尝试回收自己的临时会话目录。异常中断后，后台或界面启动时仅补清创建超过 10 分钟、身份标记与目录匹配且所属进程已退出的目录。旧版无标记目录需人工核实。
