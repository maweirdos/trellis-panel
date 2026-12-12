# crux 工程架构

## 目录与依赖

| 目录 | 责任 |
| --- | --- |
| `src/main/platform/` | 解析宿主环境、目录和临时文件归属。`windows-native.ts` 核实进程身份与目录权限，`protected-storage.ts` 提供宿主注入的加解密接口。仅依赖平台库、本层及共享契约 |
| `src/main/daemon/` | 管理后台进程、原生租约和运行时装配。能力模块不加载桌面客户端 |
| `src/main/services/` | 按业务域组织。任务执行由 `orchestrator.ts` 调度，`projection.ts` 投影步骤和审批，`session-store.ts` 读写会话，`worktree-retirement.ts` 回收已确认归属的工作树 |
| `src/shared/contracts/` | 共享工程活动、事件来源、文档类型和会话验证头。`document-material.ts` 维护持久化和传输用的文档类型，显示名称由 `packages/workspace-ui/src/team/document-labels.ts` 提供 |
| `packages/workspace-ui/src/` | `controls/` 提供共享控件、交互作用域和动画，`collaboration/` 管理任务与空间模型，`team/`、`reader/` 和 `creations/` 管理各自的界面状态。宿主通过 `workspace-host.tsx` 注入原生视图 |
| `src/renderer/src/hosts/web/` | `workspace.tsx` 装配协作界面、通知和对话框，`state.ts` 提供查询、订阅和业务动作。这里可以引用复用的渲染实现，浏览器不加载桌面专属视图 |
| `packages/team-web/src/` | 浏览器登录、团队 API 和工作区连接。通过 `@/hosts/web/` 的两个公开入口使用工作区，通过 `@workspace/` 引用公共组件和契约 |
| `packages/team-service/src/` | 服务认证、路由、串行写入和备份。`data-directory.mts` 统一服务和启动器的目录选择 |

启动时先选定桌面配置，再装配宿主和业务服务。后台、桌面和工作线程共用同一配置根。工作副本、数据库、日志、缓存与系统临时目录的边界见[数据与清理](storage.md)。

业务服务通过 `services/daemon-client/` 发送后台请求。由后台直接装配的服务只声明所需接口，例如 `services/integrations/work-ports.ts` 中的任务账本和调度接口。后台持有实际账本、租约及调度权。`services/storage/settings-checkpoint.ts` 负责校验迁移检查点，只有 `daemon/settings-owner.ts` 能推进迁移。

### 扩展与生命周期

`src/main/platform/extension-host.ts` 管理随应用构建的可信模块。模块通过 `apiVersion`、`id`、`requires` 和 `activate` 声明版本、身份、启动依赖和入口。宿主在执行入口前检查标识、缺失依赖与依赖环。同一模块的并发首次请求共享一次激活。`scope.signal` 传递取消，`scope.defer` 登记清理操作。激活失败先逆序释放资源，清理成功后才允许重试。

| 扩展点 | 装配入口 | 激活条件 | 生命周期归属 |
| --- | --- | --- | --- |
| 后台能力 | `daemon/capability-loader.ts` | 方法所属域、明确的预热意图或启动依赖 | 后台应用。`DAEMON_CAPABILITY_IDS` 同时约束模块类型与构建输出 |
| 集成连接器 | `services/integrations/providers/index.ts` | 检查连接或调用已声明的能力 | 当前进程。清单查询、配置校验不启动工作区 |
| 同步工作区 | `daemon/integration-workspaces.ts` | 所属方法、已有状态文件或作业来源 | 当前后台实例。执行与凭据准入来自同一实例 |
| 消息通道 | `daemon/im-extensions.ts` | 所属方法、已有通道状态或已配置的文档读取 | 当前后台实例。各通道分别管理连接与停止操作 |
| 通知格式化 | `services/integrations/notification-format.ts` | 首次预览或发送工作项通知 | 集成能力持有宿主。获授权的每次格式化使用独立进程和独立内存 |

`capabilityMethods` 声明方法归属并派生后台构建入口。重复声明会阻止装配。运行时能力实现 `RuntimeCapability.dispatchRuntime`。需要在执行前核对来源、准备恢复或在执行后收尾的模块实现 `authorizeBeforeCommand`。读写性质取决于请求内容时实现 `isMutation`，返回 `undefined` 时沿用静态清单。写入必须先通过关闭状态检查和命令身份校验。

例如，打开集成目录只需读取清单和受保护的连接摘要。查询 GitLab 仓库时加载仓库适配器。调用 Issue 工作区接口时才装配对应的同步工作区。`ProviderDomain.mount` 校验整组方法与静态许可清单，再一次发布。退出先关闭准入，撤销注册并释放实例，最后清理连接器。业务记录由服务持有，停用插件不删除用户资料。

已保存的来源和可执行的来源使用两套校验。持久化层检查稳定 ID、记录结构和版本。运行层另查当前构建的连接器清单。缺少连接器时保留加密连接、绑定、删除标记和作业证据，目录隐藏对应条目，调度器跳过未安装来源。重新提供相同 ID 的实现后仍需核对连接、实例、工作区和修订。禁止把旧 ID 分配给不同服务。

同进程扩展具有宿主进程的权限，只允许构建时明确导入的[可信连接器](integration-connectors.md#extension-guide)。[外部插件](plugin-sdk.md)只能使用获准的 WebAssembly 接口。项目、渲染进程和插件包均不能指定宿主脚本或可执行文件。网络、签名、最终写入和回执归原生连接器。

任务会话回收由 `OrphanReconciler` 合并重复查询。工作目录无法核实、运行中或后台不可用时保留记录。只有原目录和会话版本仍有效且后台明确返回 `E_NOT_FOUND` 才能进入带锁清理。会话接力由 `ProviderTurnStartService` 依据引擎实例、实际目录和所有者作用域查找原进程，解绑前后复核句柄。历史删除在读取快照前后分别通过本次请求的 `DeletionAuthority` 检查托管工作流和项目准入。

### 宿主与界面

共享 UI 的应用内依赖限于本包和 `src/shared/`。样式令牌和共用控件样式由 `packages/workspace-ui/src/styles/` 持有。团队设置通过 `contentApi` 接收服务。浏览器会话绑定时重置快照、导航和等待队列。切换项目或账号后，旧请求无法更新当前快照、错误提示或忙碌状态。`check:architecture` 同时检查静态、动态和类型引用以及样式依赖。

所有浏览器窗口启用沙箱和上下文隔离。`platform/preload-entries.mts` 声明预加载入口，`services/window-preferences.ts` 按窗口选择脚本。托盘、退出、交接和文档预览仅加载各自的桥接脚本，通道来自 `shared/contracts/window-channels.ts`，由 `shared/ipc-channels.ts` 汇总。主进程仍核对发送窗口、主框架和当前操作身份。

### 设计依据

| 依据 | 在 crux 中的应用 |
| --- | --- |
| [VS Code 源码组织与服务注入](https://github.com/microsoft/vscode/wiki/Source-Code-Organization) | 平台能力与工作台业务分层。`check:architecture` 检查平台反向依赖、后台能力越界、启动依赖和静态循环 |
| [DeepSeek Harness 的插件与可撤销注册](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md) | 注册与清理绑定到同一生命周期。宿主使用 `AsyncDisposableStack` 逆序清理 |
| [VS Code 扩展清单与激活](https://code.visualstudio.com/api/get-started/extension-anatomy) | 目录元数据独立于运行实现。按需加载，退出时停用 |
| [Backstage 后台扩展点](https://backstage.io/docs/backend-system/architecture/extension-points/) | 连接器按类型提供能力，方法注册仅接收受限接口，业务调用方依赖端口 |
| [WebAssembly 执行边界](https://webassembly.org/docs/security/) 与 [Node 权限约束](https://nodejs.org/docs/latest-v24.x/api/permissions.html) | 只允许受限内存导入。独立进程负责故障隔离，宿主负责时限、准入和回收 |
| [Bazel 输出目录](https://bazel.build/remote/output-directories) | 开发输出、生产构建和工具缓存分别管理。生产任务持有独立目录，打包只读取本次构建编号对应的产物 |
| [Electron 进程沙箱](https://www.electronjs.org/docs/latest/tutorial/sandbox)和 [electron-vite 多入口隔离](https://electron-vite.org/guide/isolated-build) | `isolatedEntries` 让每个预加载入口独立生成，`externalizeDeps: false` 将依赖打入脚本。构建拒绝额外的运行时模块加载 |
| Electron 的 `app.getPath`、`app.setPath` 和 `app.setAppLogsPath` | 在进程就绪前确定 `userData`、`sessionData` 和日志目录。进程会话可独立回收，业务数据单独保留 |
| XDG Base Directory Specification | 按数据、恢复状态、缓存和运行时文件的生命周期分类。Linux 团队服务读取 `XDG_DATA_HOME`，Windows 桌面采用本机应用数据目录 |
| Electron 的 `safeStorage` | 长期接入令牌由系统加密。控制权受当前操作系统用户权限约束，同一用户下仍须限制令牌读取和授权范围 |

## 从操作找到模块

| 要改的行为 | 入口与所有者 | 对外约束 |
| --- | --- | --- |
| 桌面窗口、工程切换与原生操作 | `src/main/bootstrap.ts` 选择进程角色，`src/main/index.ts` 组装 GUI，`src/main/state.ts` 持有当前工程和监听器 | `src/preload/index.ts` 提供桥接，`src/main/ipc/registry.ts` 对照 `src/shared/ipc-channels.ts` 注册通道 |
| 个人与工程目录对话、工具调用与恢复 | `src/main/daemon/runtime/conversation.ts` 接入请求，`src/main/services/conversation/orchestration/` 执行命令，`providers/` 注册驱动 | `src/shared/conversation/` 定义会话、绑定、事件和恢复协议（底层兼容历史 `'work' \| 'code'` 来源标识，UI 不设模式切换）。Pi、ACP、Codex、Claude 和 OpenCode 驱动各自对接会话协议 |
| 本地工程与材料 | `src/main/services/scan.ts`、`watcher.ts`、`documents/` 读取工程；`scan.ts` 还按白名单更新任务元数据，并按预期的文件修改时间写回规范；`local-task/`、`trellis-import/` 处理本地生命周期与显式迁入 | `services/trellis-platforms.ts` 管理平台目录、展示顺序和旧标记。更新 task.json 时保留未识别字段。跨设备材料由确定版本的引用交接。[工程归属](workspace-ownership.md) |
| 任务、分拣与阶段交接 | `src/shared/crux-domain/commands.ts` 解析命令并绑定操作人，`core.ts`、`planning.ts`、`agents.ts` 执行领域变更 | `workflow.ts` 从已知状态计算可用动作，`transition-task.ts` 在事务中重新检查身份、阶段和版本 |
| 执行输入、成果与归档 | `src/shared/team-task-inputs.ts` 定义已采用材料；`team-execution-input.ts` 定义执行时固定的输入；`team-task-execution.ts` 定义执行身份 | Flow v1 的数据定义在 `src/shared/workflow/flow-v1.ts`，Jira 搜索 DTO 在 `src/shared/jira-search.ts`。团队服务直接读取相应领域契约。材料修订、执行代次与工作副本分别有自己的恢复条件。[团队执行](team-task-execution.md) |
| 团队账号、材料、任务与同步 | `packages/team-service/src/index.ts` 组装 Fastify、认证和路由；`store-client.ts` 调用串行写入线程；`store-core.ts` 组合领域存储 | `src/shared/team-*.ts` 公开 DTO、Zod 校验与回执。`packages/team-service/src/index.ts` 提供包级导出。[HTTP API](../packages/team-service/API.md) |
| 工作台界面与团队 Web | 桌面从 `src/renderer/src/main.tsx` 启动，`my/` 管理外壳控件，`crux/` 管理协作界面；Web 通过 `packages/team-web/vite.config.ts` 将共享界面的 API 替换为浏览器适配器 | `src/renderer/src/api.ts` 使用 `window.crux` 提供的 `DesktopApi`；浏览器从 `packages/team-web/src/crux-browser-api.ts` 获取已授权能力。[设计系统](../DESIGN.md) |
| 工作流执行与本机引擎 | `services/workflow-application/service.ts` 协调执行、材料与上下文，`services/workflow-desktop.ts` 连接本机 ACP、工程与会话 | 执行协调器可独立加载。删除或接续会话前，桌面宿主重新核对工作流归属。[运行时交接](integration-daemon-runtime.md) |
| Jira、GitLab、飞书、知识服务与工具接入 | `src/main/services/integrations/registry.ts` 选择适配器；daemon 验证作用域并调度工作；`services/access/` 提供本机接入协议 | 厂商凭据、分页和重试策略由适配器处理。外部写操作沿原命令和回执恢复。[集成契约](integration-connectors.md) |
| 作品、文档与设计 | `src/main/services/{creations,documents,design-workspace,open-artifact}/` 管理本机内容；团队作品由 `packages/team-service/src/creations.ts` 管理 | 私人草稿、已固定的作品版本与发布后的共享材料有各自的所有者。[作品与共享](artifacts-space-design.md) |
| 构建与交付 | `scripts/build-desktop.mjs` 选择本次输出目录，`electron.vite.config.ts` 划分桌面入口、后台角色和 Worker。`scripts/team-local.mjs` 编排两项团队构建 | `electron-builder.yml` 定义桌面文件映射，`Dockerfile` 与 `compose.yaml` 定义团队部署。项目工具由 `scripts/install-team-trellis.mjs` 读取。[发布与回退](release.md) |

### 随应用交付的程序与项目工具

桌面入口通过 `WorkspaceHostContext` 提供嵌入聊天、个人画布和白板，聊天宿主通过 `ChatMarkdown` 提供代码块。共享协作页按宿主提供的能力展示操作。桌面、团队 Web 和团队服务分别安装自己的锁文件。团队包的类型检查从消费包解析共享源码中的第三方依赖。Web 的 `postbuild` 将许可清单、原文和资源声明写入 `dist/`，团队服务按文件路径提供下载。

`adapters/acp-v1-bridge/` 和 `adapters/zcode-acp/` 是独立适配器入口。语音 worker 来自 `resources/speech/`，飞书 worker 来自 `resources/daemon/`，打包位置以 [electron-builder.yml](../electron-builder.yml) 为准。扩展品牌图形和主题图标分别由 `resources/brand/`、`resources/collaboration/` 与各自生成脚本管理。

任务、工程规范与会话记录属于使用该工作台的工程。`.trellis/scripts/` 提供本项目使用的 Python 工具；团队安装只携带 [基线清单](../resources/team-trellis/baseline.json) 选定的脚本。`.codex/hooks/`、`.zcode/hooks/` 是各宿主调用入口。`.codex/hooks/observability_emit.py` 会在当前工程已有绑定和观测数据库时写入同一 SQLite 库。[数据库读写方](../.trellis/spec/backend/database.md)

## 依赖图

箭头表示调用或装配；跨进程的传输方式标在箭头上。

```mermaid
flowchart LR
  View[桌面 React 界面] --> Pre[preload]
  Pre -->|IPC| GUI[GUI 主进程]
  GUI -->|本机 RPC| Daemon[daemon 与运行时]
  Daemon --> Drivers[会话驱动及集成适配器]
  Browser[团队 Web] -->|HTTP| Team[团队服务]
  GUI -->|HTTP| Team
  Browser --> WebHost[浏览器工作区装配]
  WebHost --> Components[共享协作界面]
  View --> Components
  GUI --> Local[本地协作文件]
  Team -->|worker 消息| Writer[团队 SQLite 写入线程]
  Local --> Domain[协作领域命令与快照规则]
  Writer --> Domain
```

在仓库根运行 `node scripts/check-architecture.mjs --dot` 可导出当前文件级依赖图。图分别呈现源码引用和团队 Web 替换桌面 API 后的实际引用。扫描桌面、团队两端、独立适配器、语音、daemon、Open Artifact、品牌资源脚本和 JS/TS 构建工具。边区分静态导入、已擦除的类型、字面量动态导入、CommonJS 加载和 Vite worker/资源引用。IPC、HTTP、子进程与计算生成的路径需沿上表中的入口追踪。

## 状态所有权

| 状态 | 权威写入方 | 读取、缓存与恢复 |
| --- | --- | --- |
| UI 当前页、筛选、提示和阅读状态 | `src/renderer/src/store/index.ts` 组装 Zustand 切片；域工作区自行维护作用域内的编辑状态 | 只在对应的窗口、账号或工程作用域复用。切换视图不会迁移执行权 |
| 本地协作快照 | `src/main/services/crux/store.ts` 校验副本并原子替换 `store.json` | `src/shared/crux-domain/store.ts` 给域命令提供同步事务；读取返回独立快照 |
| 团队工作区和命令回执 | `packages/team-service/src/store-worker.ts` 串行处理，领域存储在同一 SQLite 写入边界内提交 | 桌面 `services/team-platform/store-core.ts` 保留离线缓存与 outbox。使用原命令标识核对结果 |
| 团队正文文件 | `store-core.ts` 按摘要发布文件，`blobs` 表登记可见正文及其计费用量。执行输入在同一写事务内检查整批新增摘要的配额后才写文件 | `packages/team-service/src/files.ts` 处理临时文件的独占创建、刷盘和清理。已有摘要在复用时核对文件内容，备份依据数据库登记项读取 |
| 对话事件、命令回执、搜索和投影 | `src/main/services/conversation/persistence/event-store.ts` 写事件与回执；同目录 `ProjectionStore.ts` 更新原生绑定和消息投影，`SearchIndex.ts` 维护全文索引 | 事件回放、原生绑定恢复和索引重建分别沿对应存储入口执行 |
| 运行进程归属、租约与退出交接 | `src/main/daemon/lease.ts` 获取和释放租约；`services/daemon-client/lifecycle.ts` 持锁并写入交接阶段；`build-identity.ts` 记录运行构建 | `lifecycle-fence.ts` 读取交接记录决定是否准入；客户端按进程身份、所属用户、安装和代次核实拥有者。[生命周期](integration-daemon-runtime.md) |
| 身份和权限 | 团队 `auth.ts` 与存储层确认主体、设备和成员资格；本机 `daemon/settings-owner.ts` 持有受保护设置 | 跨 IPC/HTTP 传递已裁剪的契约；执行命令时重新验证权限。会话、角色、空间成员资格各自独立 |
| 配置与环境 | `packages/team-service/src/config.ts` 校验部署参数；`src/main/services/store.ts` 是桌面设置入口；迁移后 GUI 写 `theme`、`desktop` 和 `recentProjects`，受保护运行时设置由 daemon 写。已准备或损坏的迁移检查点封住旧写入口 | 团队服务监听地址、桌面客户端允许连接的 origin、工作副本根目录各有独立语义 |
| 错误、重试与观测 | `src/shared/ipc-errors.ts` 定义 IPC 错误，团队服务错误映射到 HTTP；`services/team-platform/http.ts` 负责有限的读请求重连 | 远端写入的不确定结果经回执核对；`services/observability/` 和 `src/shared/observability/` 提供按工程读取的观测记录，daemon 另有自身运行日志 |

## 相似实现的适用范围

| 场景 | 技术与约束 |
| --- | --- |
| 界面呈现与草稿 | 设置界面使用 `@workspace/styles/my-tokens.css`、`@workspace/controls` 和共享密度令牌。普通折叠摘要使用 `LabeledDisclosure` 或 `SummaryDisclosure`，保留各自的标题结构、正文间距、焦点与卸载行为。按操作 ID 记录展开状态时，状态归对应列表 |
| 本地和共享数据 | 本地协作用 JSON 快照，团队 SQLite worker 持有写入事务，正文按摘要存储；服务端只在当前事务内累计新增 Blob 用量。页面缓存和 outbox 保留来源、账户和代次。Zod 校验发生在各自边界 |
| 业务失败与技术失败 | 协作输入和业务错误使用 `crux-domain/errors.ts`，空间权限错误有专用子类。HTTP 先处理权限拒绝，IPC 采用其错误信封。团队列表和事件流共享游标签名及身份校验，过期后分别返回冲突或请求重置 |
| 权威事实与读模型 | 执行事件、命令回执和文件版本用于恢复；界面当前页、搜索索引和阶段动作是不同用途的读模型。更新后者时沿对应的写入方重新获取或重建 |
| 并行开发 | 修改某个业务规则从对应领域入口开始。更改 IPC、HTTP 或 daemon 方法时，同时更新共享契约、真实宿主、消费端和已有数据的读取路径。工程规范按[写入方](../.trellis/spec/backend/database.md)、[时间字段](../.trellis/spec/shared/timestamp.md)和[错误处理](../.trellis/spec/backend/error-handling.md)定位 |

独立发布的两个 ACP 适配器在各自入口检查可执行文件。项目文档打开和 Pi 网页预览各自校验授权根、真实路径和可读类型。`object`、`recordOf` 等局部检查只描述当前协议的输入形状；调用者需要的失配结果和错误归属随协议而定。

业务术语见 [GLOSSARY.md](../GLOSSARY.md)。跨模块依赖约束见[架构决策登记簿](../.trellis/spec/guides/decisions.md)。
