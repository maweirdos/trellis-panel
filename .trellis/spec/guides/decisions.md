# 架构决策登记簿（TPD）

> **Purpose**: 所有关键架构决策的单一登记处。编号一经分配永不复用；修改决策 = 新增一条并标记
> 取代旧编号。
>
> **When to Use**: 做出影响跨文件结构、协议形状、安全边界、依赖选型的决策时，先在此登记编号，
> 再在代码与文档中引用编号。讨论参考物为外部开源项目时，必须遵守 TPD-009。

| 编号 | 标题 | 状态 | 日期 |
|---|---|---|---|
| [TPD-001](#tpd-001) | IPC 通道中央注册表 | 已采纳 | 2026-09-21 |
| [TPD-002](#tpd-002) | 通道命名保持 `domain:action` | 已采纳 | 2026-09-21 |
| [TPD-003](#tpd-003) | IPC 失败信封必带机器可读错误码 | 已采纳 | 2026-09-21 |
| [TPD-004](#tpd-004) | 主进程薄壳：index.ts / state.ts / ipc 域模块三层 | 已采纳 | 2026-09-21 |
| [TPD-005](#tpd-005) | markdown/mermaid 渲染管线强制消毒 | 已采纳 | 2026-09-21 |
| [TPD-006](#tpd-006) | zustand store 按域切片 | 已采纳 | 2026-09-21 |
| [TPD-007](#tpd-007) | TPAP 本地控制面安全底线 | 已采纳 | 2026-09-21 |
| [TPD-008](#tpd-008) | 事件重连凭 `{epoch, seq}` 游标，不依赖墙钟 | 已采纳 | 2026-09-21 |
| [TPD-009](#tpd-009) | 外部项目引用一律 clean-room | 已采纳 | 2026-09-21 |
| [TPD-010](#tpd-010) | 工作区路径围栏统一函数 | 已采纳 | 2026-09-21 |
| [TPD-011](#tpd-011) | 工具输出截断必须显式契约化 | 已采纳 | 2026-09-21 |
| [TPD-012](#tpd-012) | 模型目录发现优先 + models.dev 富化 | 已采纳 | 2026-09-21 |
| [TPD-013](#tpd-013) | 对话转录 Entry 管道 + 滚动状态机 | 已采纳 | 2026-09-21 |
| [TPD-014](#tpd-014) | 思考流独立契约与档位映射 | 已采纳 | 2026-09-22 |
| [TPD-015](#tpd-015) | 出网代理统一走同实例 undici dispatcher | 已采纳 | 2026-09-22 |
| [TPD-016](#tpd-016) | 会话存储树结构：编辑/重新生成都生成兄弟分支 | 已采纳 | 2026-09-22 |
| [TPD-017](#tpd-017) | 转录区渲染契约：Entry 引用复用 | 已采纳 | 2026-09-22 |
| [TPD-018](#tpd-018) | 网关工具默认全量、deferred 模式按需检索 | 已采纳 | 2026-09-22 |
| [TPD-019](#tpd-019) | 多模态输入：dataURL 传输、协议分片、硬门槛 | 已采纳 | 2026-09-22 |
| [TPD-020](#tpd-020) | Agent 工具循环与三态权限卡 | 已采纳 | 2026-09-22 |
| [TPD-021](#tpd-021) | Steer：turn 内边界注入 | 已采纳 | 2026-09-22 |
| [TPD-022](#tpd-022) | response 格式图像分片 + 面板截图问 AI | 已采纳 | 2026-09-22 |
| [TPD-023](#tpd-023) | 分支切换下潜到最深叶（局部视图语义） | 已采纳 | 2026-09-22 |
| [TPD-024](#tpd-024) | agent 循环按 activeTools 恢复工具 schema | 已采纳 | 2026-09-22 |
| [TPD-025](#tpd-025) | 外部集成采用能力端口、注册表与内置适配器 | 已采纳 | 2026-10-18 |
| [TPD-026](#tpd-026-managed-workflow-contracts-preserve-scoped-identity-and-separate-authorities) | Managed workflow contracts preserve scoped identity and separate authorities | Accepted | 2026-10-20 |
| [TPD-027](#tpd-027) | 宿主依赖方向与共享业务契约 | 已采纳 | 2026-12-03 |

---

<a id="tpd-001"></a>

## TPD-001: IPC 通道中央注册表

- **决策**: 全部 IPC 通道（invoke 与事件）集中在 `src/shared/ipc-channels.ts` 以常量声明；
  主进程侧所有注册经 `src/main/ipc/registry.ts` 的 `handle/on` 包装器进行，dev 下注册未声明
  通道立即抛错；preload 只引用常量。
- **理由**: 通道字符串散落 25+ 处时，"拼写错一个字符静默失效"是最常见回归源；中央注册表使
  通道清单可审计、可 grep、可断言。
- **替代案**: preload 用 `typeof api` 反推类型 —— 不约束主进程侧命名，放弃。

<a id="tpd-002"></a>

## TPD-002: 通道命名保持 `domain:action`

- **决策**: 新通道沿用 `<domain>:<action>` 字面量；事件通道集中在 `ipcEvent` 节与 invoke 通道
  分节管理；不改为斜杠分隔的 URI 风格。
- **理由**: Electron 生态惯例即冒号风格；改名属纯 churn（120+ 通道 × 两侧），零功能收益、
  纯回归风险。"命名原则"的实质是"域前缀 + 中央声明 + 事件单列"，与分隔符无关。
- **替代案**: 全量改为 `tpanel/<domain>/<action>` —— 否决，理由如上。

<a id="tpd-003"></a>

## TPD-003: IPC 失败信封必带机器可读错误码

- **决策**: 所有 `{ok:false}` 响应必须携带 `code`（`src/shared/ipc-errors.ts` 的
  `IpcErrorCode` 枚举），经 `ipcFail(code, error, extra?)` 构造；`error` 仍是人读文案；
  渲染层缺 `code` 视为 legacy 数据，不得在新代码中产生无码失败。
- **理由**: 文案面向人不面向分支；没有码，渲染层无法区分"未打开项目"与"网络失败"这类
  需要不同 UI 反应的状态。
- **替代案**: 抛 Error 让 invoke reject —— Electron 的 reject 序列化信息弱且无法承载结构化
  附加字段（如 conflict），放弃。

<a id="tpd-004"></a>

## TPD-004: 主进程薄壳：index.ts / state.ts / ipc 域模块三层

- **决策**: `src/main/index.ts` 只保留窗口/托盘/快捷键/更新器/生命周期/深链；项目态与跨域
  助手收敛 `src/main/state.ts`；全部 `ipcMain.handle/on` 注册按域放 `src/main/ipc/<domain>.ts`，
  唯一入口 `ipc/index.ts` 的 `registerIpc(deps)`；窗口能力经 `WindowDeps` 注入，域模块不直接
  持有窗口引用。项目切换统一走 `state.openProjectAt`（面板与深链双入口合一）。
- **理由**: 1561 行的 index.ts 让"改一个域要读懂全 app"；三层后改动半径 = 单个域文件。
- **替代案**: 依赖注入容器 —— 对当前规模过度设计，模块级单例足够。

<a id="tpd-005"></a>

## TPD-005: markdown/mermaid 渲染管线强制消毒

- **决策**: mermaid 初始化 `securityLevel:'strict'`（禁 HTML 标签与 click 回调），渲染产物经
  DOMPurify（SVG profile，禁 foreignObject/script）后才允许 `dangerouslySetInnerHTML`；
  MarkdownView 挂 `rehype-sanitize`（default schema）作纵深防御。
- **理由**: 渲染内容来自外部（任务文档、Jira 导入、AI 输出、WeKnora 远端文档），mermaid
  `loose` 模式 + 裸 innerHTML 是真实 XSS 注入点（Electron renderer 即使有 contextIsolation，
  注入脚本仍可调用 preload 暴露的全部 IPC 能力）。
- **替代案**: 仅依赖 contextIsolation —— 否决，preload 桥即能力面，renderer 失守等于失守。

<a id="tpd-006"></a>

## TPD-006: zustand store 按域切片

- **决策**: store 按 session/ui/toast/viewer/todos/inbox 六域切片（`store/slices/`），
  `store/index.ts` 组合并统一导出；类型集中在 `store/types.ts`（`AppSlice<T>` 构造器类型）。
  **注意：实现目录为 `store/`，不得再有同名 `store.ts` 与其并存**（模块解析自引用成环，
  类型退化为 any）。
- **理由**: 单体 store 让无关域的状态更新互相触发渲染；切片让域内聚、测试可按域构造。
- **替代案**: 多 store 实例 —— 页面跨域组合选择器更繁琐，放弃。

<a id="tpd-007"></a>

## TPD-007: TPAP 本地控制面安全底线

- **决策**: 见 `docs/access-protocol.md` §5 与 `backend/access-protocol-security.md`：
  恒环回绑定（无配置面）、Bearer token 常量时间比较、变更类操作必须 `confirm:true`
  （422 拒绝且零副作用）、requestId 幂等缓存、默认关闭、请求体 1MiB 上限、
  读路径复用面板内部同一实现。
- **理由**: 本地控制面是"renderer 之外的第二个能力面"；每一道门槛都对应一类真实攻击
  （DNS rebinding/恶意网页探测 → 恒环回+token；重试风暴 → 幂等；半实现客户端 → confirm）。
- **替代案**: 校验 Origin/Host 头 —— 对非浏览器客户端无意义，token 更通用。

<a id="tpd-008"></a>

## TPD-008: 事件重连凭 `{epoch, seq}` 游标，不依赖墙钟

- **决策**: 持久事件带进程内单调 seq；epoch 每次启动重新生成，跨重启必变；客户端 cursor
  的 epoch 不匹配或 seq 落在已丢弃区间 → 返回 `reset:true` 强制全量重拉。
- **理由**: 墙钟在休眠/回拨/双实例场景不可靠；epoch 使"续传合法性"成为 O(1) 判断。
- **替代案**: 时间戳游标 / 全量轮询 —— 均否决。

<a id="tpd-009"></a>

## TPD-009: 外部项目引用一律 clean-room

- **决策**: 参考其他开源项目时：只吸收"思想分类"（架构分层、协议语义、安全门槛等通用工程
  概念），不复制其源代码、文档原文、patch；实现与文档独立撰写；产出物头部注明 clean-room
  声明；引入其 npm 依赖前先核对该依赖自身许可证（依赖方协议不传染上游，但 patch 过的
  依赖属于依赖方代码）。
- **理由**: 版权保护"表达"不保护"思想"——合规的参考路径是读文档→做笔记→关掉源码→
  自己写；直接拷代码会把对方 copyleft（如 LGPL）传染进本项目 MIT。
- **替代案**: 直接拷代码并遵守对方协议开源 —— 与本项目 MIT 目标冲突，仅在愿意整体换协议
  时作为选项。

<a id="tpd-010"></a>

## TPD-010: 工作区路径围栏统一函数

- **决策**: 所有接受"项目内相对路径/文件名"参数的代码必须经 `src/main/services/fence.ts`
  的 `insideRoot` / `insideRootAbs` 校验；越界一律失败（网关工具内 throw，走 `ok:false` 信封）。
- **理由**: gateway 的 `trellis_get_spec`/`trellis_get_task`/`syncSpecFromRemote` 曾可用
  `../` 读到项目外任意文件——外部可触达的读接口即能力面。
- **替代案**: 逐处手写 startsWith 校验 —— 已发生过漏（本决策前的真实漏洞），必须统一。

<a id="tpd-011"></a>

## TPD-011: 工具输出截断必须显式契约化

- **决策**: 网关工具输出超限时响应携带 `truncated: true` 与 `totalChars`（截断前总长），
  `preview` 字段承载截断文本；消费方据此可提示"结果被截断"。
- **理由**: 静默截断让调用方（人或模型）误以为拿到了完整数据；截断是降级不是正常路径，
  必须可被感知。
- **替代案**: 不截断 —— 上下文/UI 双爆炸，否决。

<a id="tpd-012"></a>

## TPD-012: 模型目录发现优先 + models.dev 富化

- **决策**: 模型列表以供应商自有 `/models` 端点为权威（无 key 也允许探测本地网关）；
  models.dev `api.json`（`{provider: {models: {modelId: {context_window, max_output_tokens}}}}`）
  仅做元数据富化，缓存于 userData（TTL 24h），离线/超时静默回退过期缓存或跳过。
- **理由**: 供应商才是"部署了哪些模型"的事实源；models.dev 补的是上下文窗口等静态参数；
  两者都不该硬编码进面板。
- **替代案**: 维护本地模型矩阵 —— 立即过时，否决。

<a id="tpd-013"></a>

## TPD-013: 对话转录 Entry 管道 + 滚动状态机

- **决策**: 对话页渲染走 `buildEntries(messages)` 纯函数（连续 assistant 消息合并为回合）；
  滚动行为收敛于 `useTranscriptScroll`（仅当用户本在底部 ±48px 才跟随，否则显示"回到底部"）
  与 `useTranscriptWindow`（默认只渲染尾部 40 条，向上翻页扩窗）。流式增量不属于落库消息，
  由 store 的 streaming 态单独渲染。
- **理由**: 消息→条目的纯函数分离让工具卡/折叠等后续能力只改一个函数；滚动是聊天 UX 的
  第一差评来源，必须集中管控。
- **替代案**: 消息数组直接 map 渲染 + 全量 DOM —— 长会话卡顿，否决。

<a id="tpd-014"></a>

## TPD-014: 思考流独立契约与档位映射

- **决策**: reasoning（思考流）与正文在任何层面都分离：aiChatStream 以 onReasoning 独立回调；
  chat:output 事件以 `reasoning` 字段与 `delta` 互斥下发；ChatMessage 持久化可选 `reasoning`；
  转录区以独立折叠条目渲染（默认收起、流式时展开）。思考档位（off/low/medium/high）随会话
  持久化，按协议映射：anthropic→thinking.budget_tokens（4096/8192/16384，且 max_tokens>budget）；
  openai 兼容→reasoning_effort；off 一律不携带任何思考参数；ollama/response v1 不发参数
  （被动解析仍然生效）。
- **理由**: 思考流混入正文会污染 Markdown 渲染与历史上下文；档位是请求参数而非 UI 装饰，
  必须落在请求体契约上并有冒烟断言。
- **替代案**: 把 reasoning 拼进 content —— 无法区分展示、无法独立折叠，否决。

<a id="tpd-015"></a>

## TPD-015: 出网代理统一走同实例 undici dispatcher

- **决策**: Node 侧出网（AI 四形态/模型探测/models.dev）统一经 `services/proxy.ts` 的
  `proxiedFetch`——启用代理时用 **npm undici 自带的 fetch + ProxyAgent**（同实例），禁用时
  回退全局 fetch 直连；Chromium 侧（weknora net.fetch）经 `session.setProxy(fixed_servers)`。
  禁止把 npm undici 的 ProxyAgent 塞进 Node 全局 fetch 的 init.dispatcher。
- **理由**: Node 内置 fetch 与 npm undici 是两个实例，Handler 协议版本不兼容
  （实测报 `invalid onRequestStart method`）；跨实例 dispatcher 必然失败。
- **替代案**: setGlobalDispatcher —— 只影响 npm undici 实例，对全局 fetch 无效，否决。
- **修订（2026-09-22，二）**: 已升级 Electron 33→44.4.3（内置 Node 24.21），undici 解锁
  **8.11.x**（真实 Electron 加载验证通过）。版本矩阵：Electron 33（Node 20.18）→ undici 必须
  6.28.x（v7+/v8 顶层调用 `webidl.util.markAsUncloneable`，Node ≥22 才有）；Electron ≥35
  （Node ≥22）→ undici v7/v8 可用。行为差异备忘：undici v6 ProxyAgent 对 http 目标走
  CONNECT 隧道，v8 为 absolute-form 直转——代理实现应两者兼备（冒烟代理已双形态支持）。
  历史教训（同日）：降级期间曾锁定 6.28 并要求"升 Electron 前不得升 undici"，该约束随
  本次升级解除。

<a id="tpd-016"></a>

## TPD-016: 会话存储树结构：编辑/重新生成都生成兄弟分支

- **决策**: 会话 JSON v2 = `{version:2, nodes:{id→ChatNode}, activeLeaf}`；活跃对话 = activeLeaf
  回溯路径。编辑重发（user 兄弟）、regenerate（assistant 兄弟）都生成新兄弟节点并切换
  activeLeaf，旧分支永久保留可切回；禁止物理删除旧回答。v1 线性格式打开时自动迁移为链。
- **理由**: 线性数组迫使 regenerate 丢弃旧回答；树结构让"换一个回答/改一个问题"成为
  可逆操作，成本仅是节点引用。
- **替代案**: 线性数组 + 备份文件 —— 状态分裂，否决。

<a id="tpd-017"></a>

## TPD-017: 转录区渲染契约：Entry 引用复用

- **决策**: `reuseEntries(prev, next)`——同位置 key/内容/思考流/兄弟三元组全等的条目复用
  prev 对象引用；Chat 页经 `useChatEntries` 持有 prev 链。恒等输入和连续恒等构建须保持引用稳定；流式增长仅替换尾条，保留前缀引用。
- **理由**: 流式每 delta 重建全条目会让 React.memo 全部失效、整列表重渲染；身份复用是
  零成本跳过重渲染的前提。
- **替代案**: 上虚拟滚动库 —— 不解决对象身份问题，且引入布局约束，否决。

<a id="tpd-018"></a>

## TPD-018: 网关工具默认全量、deferred 模式按需检索

- **决策**: `/tpap/v1/tools` 默认返回全量目录（面板内消费不变）；`?mode=deferred` 仅返回
  `tool_search` 元工具；`POST /tool_search`（只读）按名称/描述/upstreamId 检索返回匹配定义。
  面板内部调用路径不受影响。
- **理由**: 工具数量增长后全量目录浪费外部客户端上下文；deferred 是纯增量模式，不破坏
  既有消费者。
- **替代案**: 服务端强制所有客户端 deferred —— 破坏兼容，否决。

<a id="tpd-019"></a>

## TPD-019: 多模态输入：dataURL 传输、协议分片、硬门槛

- **决策**: 图片以 dataURL 从渲染层传输，主进程解析为 `{mediaType, dataBase64}` 随消息节点
  持久化；aiChatStream 按协议升维 user 消息 content 为分片数组（openai image_url /
  anthropic image.source.base64 / ollama images 裸 base64）；硬门槛：每消息 ≤4 张、单张
  dataURL ≤4MB、仅 image/*；response 格式 v1 不支持（文档注明）。
- **理由**: 个人量级存储下 base64 内联可接受（免文件管理）；分片升维只发生在协议边界，
  存储/事件/渲染统一用 ChatMessage 单一形状；门槛防内存滥用。
- **替代案**: 图片落盘 userData + 引用 —— 会话可移植性差，规模化后再迁移。

<a id="tpd-020"></a>

## TPD-020: Agent 工具循环与三态权限卡

- **决策**: agent 会话的 turn = 工具轮循环（≤6 轮，openai tool_calls 流式聚合，轮内文本静默
  缓冲）+ 最终回答（无 tools，流式上屏）。每次工具调用先过权限 broker：
  allow-once / allow-session(按工具名随会话持久化 allowedTools) / deny，120s（可配置）超时
  默认 deny；deny/超时以"用户拒绝"文案作为工具结果回灌模型，不中断回答。
  工具执行复用 GatewayManager.executeTool（fence/截断/审计继承，TPD-010/011）。
- **理由**: 权限是"能力×时机"的产物：同工具的一次放行不应永久放行；deny 不应毁掉整轮对话；
  超时必须有确定性默认值。
- **替代案**: 全部自动允许 —— 违背 TPD-007 精神，否决。

<a id="tpd-021"></a>

## TPD-021: Steer：turn 内边界注入

- **决策**: 运行中 Alt+Enter 触发 steer：文本立即经 chat:steer 事件上屏，并在工具循环的下一个
  轮边界作为 user 消息并入请求上下文；turn 结束仍有残留 steer 时自动转为排队发送（不丢字）。
  非运行状态 steer 被拒绝。
- **理由**: steer 的价值是"不打断、不排队"地纠偏；边界注入把竞态收敛到确定的同步点。
- **替代案**: 中断重发 —— 丢失已有工具轮成果，否决。

<a id="tpd-022"></a>

## TPD-022: response 格式图像分片 + 面板截图问 AI

- **决策**: response 格式含图 user 消息升维 `[{type:'input_image',image_url:dataURL},{type:'input_text',text}]`；
  composer 增"截图问 AI"按钮（主窗口 capturePage → PNG dataURL → 附件流程）。
- **理由**: 补齐四形态中最后的多模态缺口；面板截图直接问 AI 是桌面面板的刚需场景。
- **替代案**: 无。

<a id="tpd-023"></a>

## TPD-023: 分支切换下潜到最深叶

- **决策**: chat:branch 切换节点后沿"最后子节点"链自动下潜到该分支最深后代叶——
  切回旧分支即看到完整旧问答，而非截断在切换点。
- **理由**: 截断视图让"切回旧分支"只显示提问无回答，违背用户直觉；下潜使分支切换
  语义等价于"查看该分支完整对话"。
- **替代案**: 并排展示多分支 —— UI 复杂度高，作为远期观察。

<a id="tpd-024"></a>

## TPD-024: agent 循环按 activeTools 恢复工具 schema

- **决策**: 会话记录 `activeTools`（成功执行过的工具名）；agent 循环请求仅携带 activeTools
  匹配的工具 schema，无记录则全量下发。工具_search/deferred 模式（TPD-018）不受影响。
- **理由**: 上下文经济性——模型每轮只需它"用过且成功"的工具定义；成功执行即最可靠的
  激活证据。
- **替代案**: 全量常驻 —— 工具数增长后上下文浪费，否决。

<a id="tpd-025"></a>

## TPD-025: 外部集成采用能力端口、注册表与内置适配器

- **决策**: 集成逻辑在主进程内按任务来源、仓库、通知能力拆分端口；提供方清单与适配器经统一注册表解析。连接、项目绑定、远端实例/对象身份分别管理，凭证仅在主进程解密。新接口返回脱敏 DTO，遵循 TPD-001–004/015；沿用既有 Jira Server 8.1 REST v2 和本地任务恢复流程，仓库优先复用 Octokit/Gitbeaker。具体实现见当前任务 design.md。
- **拓展边界**: 连接器随应用发布，配置和项目绑定可运行时启停；新增实现需要应用发版。第三方代码下载安装、热加载、进程隔离插件平台不属于首期。
- **兼容约束**: 保留旧 Jira/GitLab 设置与调用路径，实例级身份参与工单去重；显式远端写入和手动群通知不自动重试不确定结果。微信/企业微信延期。
- **理由**: 六个提供方共享身份、配置和任务归属，但协议/能力不同。以稳定端口隔离 SDK 和厂商差异，避免 UI/服务散布条件分支，也无需引入完整自动化平台。
- **验证约束**: 用户明确要求不执行测试/构建，本任务仅静态源码与差异审阅；不得据此声明运行时或真实投递验收通过。

### GitLab 浏览器授权补充（2026-10-18）

- 用户明确选择浏览器授权登录。GitLab 新连接提供 OAuth PKCE 与 PAT 两种声明式认证方式；未带认证方式的旧 PAT 连接仍按 PAT 解析，旧密码授权设置保持兼容。
- 协议校验复用 oauth4webapi，API 仍复用 Gitbeaker；授权使用外部浏览器、仅环回监听、一次性 state/PKCE 和超时取消。令牌兑换、加密落盘、串行刷新与轮换守卫都在主进程，渲染层只得到脱敏连接状态。
- 自建实例的 OAuth Application ID 来自该实例注册的公开客户端应用，不复用其他应用 ID，不内置 Client Secret，不把用户 GitLab 密码交给渲染层。

<a id="tpd-026"></a>

## TPD-026: Managed workflow contracts preserve scoped identity and separate authorities

- **Decision**: introduce an additive, runtime-validated shared workflow contract boundary. Jira issue/version state, local Trellis task state, managed run/step state and material publication are separate facts. One issue may bind several local tasks; an archived local task never implies final issue QA completion.
- **Identity**: include the actual project, Jira instance, repository/workspace and stable task scope where applicable. Unknown attribution remains explicit. Moving or archiving a local task uses the existing stable identity/alias authority rather than matching its title or the current UI selection.
- **Definition and projection**: derive the execution-plan and graph identities from one validated definition. Presentation layout cannot change executable topology or reuse identity. Input identity includes the effective instruction, role/engine/capability and material versions; a display revision is not a substitute for a full material digest.
- **Compatibility**: legacy adapters preserve unknown fields and custom statuses without rewriting original files. Unsupported legacy semantics are diagnosed. Existing Flow/ACP/Jira execution remains unchanged during R0; persistence, scheduling, actual engine driving and the conversation graph are subsequent tasks.
- **Reuse boundary**: follow TPD-009 for independently authored product code and documentation. Fixed ZCode/DSH sources inform adapter boundaries and later library evaluation; their prototype results or source availability are not claims that a production scheduler, driver or plugin runtime is installed.
- **Reason**: later runtime, team, Jira and UI consumers need matching identities and failure semantics without creating a second source of truth or prematurely reporting business completion.
- **Validation**: the owning R0-01 task requires executable scope-collision, legacy-preservation, multi-local-task and plan/graph-layout-invariance checks. The actual public APIs and failure matrix belong in the shared workflow code-spec once implementation signatures are frozen.

<a id="tpd-027"></a>

## TPD-027 宿主依赖方向与共享业务契约

桌面主进程、preload、渲染层与团队服务分别引用共享契约。共享模块保持宿主无关。团队 Web 可以引用桌面已有的协作界面，由浏览器适配器提供宿主能力。这使同一份空间、任务与交接规则可以同时服务本地 JSON 事务和团队 SQLite 事务。

渲染层的页面加载与预热由应用外壳装配。状态切片通过调用入口接收所需的启动操作。桌面入口向共享协作界面提供聊天、个人画布和白板组件。团队 Web 使用自己的依赖锁文件编译共享源码，其运行时依赖图必须留在浏览器可交付范围内。

生产源码的静态模块初始化依赖必须无环。宿主间的 IPC、HTTP 与 worker 协议通过各自的契约交互。根类型检查先执行 `check:architecture`；文件级图及传输边界见[工程架构](../../../docs/architecture.md)。
