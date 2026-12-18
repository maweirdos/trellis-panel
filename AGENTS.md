<!-- TRELLIS:START -->
# Trellis Instructions

These instructions are for AI assistants working in this project.

This project is managed by Trellis. The working knowledge you need lives under `.trellis/`:

- `.trellis/workflow.md` — development phases, when to create tasks, skill routing
- `.trellis/spec/` — package- and layer-scoped coding guidelines (read before writing code in a given layer)
- `.trellis/workspace/` — per-developer journals and session traces
- `.trellis/tasks/` — active and archived tasks (PRDs, research, jsonl context)

If a Trellis command is available on your platform (e.g. `/trellis:finish-work`, `/trellis:continue`), prefer it over manual steps. Not every platform exposes every command.

If you're using Codex or another agent-capable tool, additional project-scoped helpers may live in:
- `.agents/skills/` — reusable Trellis skills
- `.codex/agents/` — optional custom subagents

Managed by Trellis. Edits outside this block are preserved; edits inside may be overwritten by a future `trellis update`.

<!-- TRELLIS:END -->

## 文字输出（仅限 AI 与用户对话）
与用户交流使用大白话并结合场景来解释说明（此条仅约束聊天回复，**绝不**允许把解释性话术写进产品 UI 界面）。

# 本地验证规范 (Local verification)

- 保持项目自有的测试代码、测试固件（fixtures）、模拟数据（mocks）、快照及验证报告仅在本地保留，不得暂存（stage）、提交（commit）或强制添加至代码库。
- 将临时验证脚本及产物统一放置在操作系统 TEMP 临时目录下，严禁引入被跟踪的测试运行器、CI 测试作业或仅供测试的依赖项。
- 完整保留生产检查与生命周期保护规则：`check:acpx`、`check:ui`、`typecheck`、`build`、`postinstall` 以及现有的开发/构建/类型检查/打包保护，执行适用的生产检查并汇报结果。
- 禁止修改全局 Git 配置或 Git hooks 来强制推行这些规则。
- 涉及注册表写入或卸载清理的真实安装验收必须在隔离 Windows 用户或虚拟机中执行；TEMP 安装目录不隔离 HKCU。不得对日常 Windows 用户的注册表执行测试清理或递归删除。
- PowerShell 验证脚本不得将 `$Matches`、`$PID`、`$HOME` 等自动变量用作业务变量；正则匹配会覆盖大小写不敏感的 `$Matches`。删除或移动前必须校验非空的规范绝对路径和目标归属，任何校验错误立即终止脚本，不得继续清理。

# UI/UX 设计标准与执行红线 (UI design standard)

> **强制声明**：以下“界面文案红线”与“动效与动画强制红线”适用于**所有**前端改动（含新页面、重设计、局部组件修改与小修），属于开发与审查的硬性阻断项，违规代码不得直接交付。

## 按需查阅与冲突裁决

- **任何前端局部调整**：必须先遵守下方两项硬红线，并阅读受影响模块对应的 `.trellis/spec/` 文档。
- **样式、控件、交互与布局调整**：必读 [DESIGN.md](DESIGN.md) 相关章节、[MOTION.md](MOTION.md)、[前端视觉与交互设计规范](.trellis/spec/frontend/design-principles.md) 与 [前端样式规范](.trellis/spec/frontend/css-design.md)。
- **新页面或重设计**：先通读 [PRODUCT.md](PRODUCT.md)、[前端视觉与交互设计规范](.trellis/spec/frontend/design-principles.md) 与 [MOTION.md](MOTION.md)，再对照 [DESIGN.md](DESIGN.md) 与 [前端样式规范](.trellis/spec/frontend/css-design.md)。
- **冲突裁决**：`impeccable`、`ui-and-motion` 等通用前端技能的默认建议若与 `DESIGN.md`、`MOTION.md`、`design-principles.md` 或 `css-design.md` 冲突（例如 `10px` 圆角、浅色卡片 `1px` 发丝边配合微阴影、按钮零位移沉降按压、严禁界面解释文字），一律以本项目上述四份规范为准。

## 界面文案红线（默认严禁一切解释性文字描述）

- **默认禁止（白名单制）**：产品 UI 必须通过布局、层级、图标、控件形态、默认值和真实状态变化直接表达，**默认严禁一切解释性文字描述**。写不出明确用户决策价值的文字，**一律禁止写入界面**。
- **明令禁止（出现即视为缺陷，直接删改）**：
  - 页面头部副标题介绍、功能说明、使用指引、操作教学（如“点击 XX 将为您……”“在此管理您的……”）、欢迎口号或营销话术；
  - 卡片、分组面板、菜单项、弹窗、空状态、输入框下方或 `placeholder` 中的解释段落、注意事项、防御性免责提示；
  - 技术实现原理、内部模块/架构/协议术语，以及常驻或永久性的成功说明段落。
- **仅允许保留的四类文字（唯一白名单）**：
  1. **真实业务数据与对象标识**：对象名称、文件名、状态值、时间戳、计数等真实内容；
  2. **简短操作名与字段标签**：按钮、菜单、表单标签（图标含义不明确时保留简短名称，禁止把理解负担丢给悬停提示）；
  3. **决策前风险与权限告知**：数据丢失、权限变更、不可逆后果等影响当前决策的必要提示；
  4. **可操作错误反馈**：简短失败原因 + 直接恢复操作（错误码、堆栈与原始诊断默认折叠，按需展开）。
- **低频补充与存量清理**：确有低频帮助信息时，**严禁**常驻铺在页面、卡片或条目下方，只允许收纳到显式信息图标悬停/聚焦或按需展开入口；修改既有界面时，顺手清理目标范围内的冗余描述文字。

## 动效与动画强制红线（必须执行）

- **唯一令牌与共享原语**：所有新增或重构交互**必须**严格执行 [MOTION.md](MOTION.md) 与 [前端动效与防抖系统规范](.trellis/spec/frontend/motion-system.md)，复用 `packages/workspace-ui/src/styles/my-tokens.css`、`my-motion.css` 与 `packages/workspace-ui` / `src/renderer/src/my/ui.tsx` 共享原语；**严禁**手写私有动画时长/缓动数值、新建平行动画样式或引入第三方动画库。
- **强制原语配对（严禁生硬硬切）**：
  - **浮层与显隐切换**：弹窗、下拉菜单、气泡、抽屉、浮动胶囊、筛选芯片等**必须**经 `usePresence` / `Modal` / `Dropdown` / `Tooltip` 提供完整进退场双态动画（进柔 `160ms–220ms` / 退快 `130ms`）；**严禁**外层直接 `if (!open) return null` 绕过退场动画，**严禁**裸用 `animate-fade-in` 只进不退。
  - **折叠展开与虚拟列表分治**：常规文档流折叠**必须**使用 `<DisclosureGrid mode="flow">`（`0fr ↔ 1fr`，超 40 行自动直切）；`LegendList` 等绝对定位虚拟列表顶层行**必须**使用 `<DisclosureGrid mode="reveal">`，**严禁**对虚拟列表顶层行做容器高度动画。
  - **长内容展开**：长正文/日志/预览解裁切**必须**使用 `<ContentClamp>`，**严禁**硬切 `max-height: none` 导致下方内容跳动。
  - **加载与页面交接**：懒加载、路由与异步就绪交接**必须**经 `<LazyStage>` + `<PageLoading>` 平滑过渡（快于 `140ms` 不显转圈/流光条），**严禁**加载完毕硬切闪现或露出空白/临时界面。
  - **AI 工作台与高频微交互**：AI 思考扫光与阶段切换、工具轨迹、数字滚动、非虚拟列表重排、复制图标切换、同步骨架屏、上下文树图、高危长按确认、菜单光枕跟随、连接心跳与空状态，**必须**优先复用 `MOTION.md` §5 已有共享原语（`ShimmerText`、`NumberTicker`、`useSmoothValue`、`useFlipList`、`useGlideHighlight`、`CopyMorphIcon`、`SkeletonGroup`、`ContextMapBar`、`HoldToConfirmButton`、`KnockIndicator`、`EmptyState`）。
  - **以视觉与动效直接表意（替代解释文字）**：当界面去掉解释文字后用户仍可能困惑意图、分不清选项差异或难以预判后果时，**必须**优先通过视觉形态与因果动效直接表意（结果预演、形态连续、物理阻尼、状态节律），不再靠文字段落补救；图形须 100% 源自产品既有令牌与几何语法（拒绝卡通插画与死板循环蚂蚁线），围绕真实对象标识紧凑嵌入，不挤压主内容区；交互预演遵循「切换/初见演 1 遍后静驻终态，悬停/聚焦控制项或图示时温和呼吸循环」节奏，不得在打开时触发额外重型子进程。
- **零抖动与渲染安全硬约束**：
  - **零抖动按压**：普通按钮、图标按钮、导航项与可点击卡片在 `:hover` / `:active` **严禁**施加 `translateY` 位移或 `scale` 缩放，仅允许 `45ms` 底色沉降与 `--my-shadow-pressed` 阴影收平；激活/选中/展开态**严禁**改 `font-weight`、`padding`、`border-width` 或宽度引起位移抖动。
  - **ClearType 与 Sticky 安全**：所有进场 `@keyframes` 终态**必须**归零至 `transform: none` 且使用 `backwards` 或省略 fill-mode，**严禁** `forwards` 锁留合成层；全视口遮罩与吸顶头**严禁** `backdrop-filter`；`:hover / :focus / :active` **严禁**改写 `overflow` / `scrollbar-*`。
  - **可中断与无障碍降级**：所有动效**必须**随时可中途反向打断、不阻断操作、不以 `animationend` / `transitionend` 推进业务状态，并在 `prefers-reduced-motion: reduce` 下收敛为即时直切且功能完整。

## 核心视觉红线

- 以设置界面为视觉基线，复用共享组件与设计令牌，保持 `bg-shell` → `bg-canvas` → `bg-panel` → `bg-elevated` 四层表面层级与细描边/微阴影。
- 普通条目名称使用 `my-item-title`，仅在命中白名单且确有必要时使用 `my-item-description`；普通居中页面内容区上限 `1120px`，表格、看板与分栏工作区可铺满。
- 中性色为主，点睛色不超过界面有效面积的 5%；语义状态提供颜色之外的文字或图形反馈。
- 发送、停止等图标式快捷操作默认无外框与实心底框，保留共享悬停、按下与键盘焦点反馈；含义不明确的操作显示简短名称。选择器主标签仅显示目标项名称，需区分同名项时在次级位置显示来源。
- 圆角统一使用 `--my-radius-base: 10px`，主对话编写器外层使用 `--my-radius-composer: 16px`，三档密度共用同一圆角令牌；圆形/轨道用 `full` 或 `round`，拼接内侧与全屏贴边用 `0`。页面禁止自行声明局部圆角。

## 交互与状态原则

- 系统能可靠判断的直接给结果，能安全代办的直接执行并反馈；仅缺少必要业务信息或需授权/决策时就地提问。
- 权限、数据丢失风险与不可逆影响在用户决定前明确呈现；破坏性操作远离常用入口，需授权的操作获准后执行。
- 同一项操作保持一致名称、入口与反馈；操作立即回应并保持焦点或按组件规则恢复焦点，可逆操作提供撤销。
- **单一控制轴（严禁功能重叠）**：多模式操作坚持「1 个模式选择 = 1 套真实预演状态 = 1 组匹配表单与主动作」；切换模式时同步隐去无关输入项，严禁在同屏并排放置职责重叠的入口、下拉项或互相打架的操作按钮。

## 前端验收（按改动风险分级）

- **文案与局部样式微调**：运行 `npm run typecheck` 与 `npm run check:ui`，逐项核对无新增冗余解释文字、未破坏既有动效，确认受影响视图渲染正常，不必做全矩阵回归。
- **布局、共享组件与核心交互改动**：运行 `npm run typecheck` 与 `npm run check:ui`，核对文案白名单与动效原语接入，并在实际界面检查三套正式主题（`light / dark / midnight`）、三档界面密度（Small / Standard / Large）、键盘焦点、悬停、进退场/中途打断与减弱动态效果；桌面端覆盖窄窗口与宽屏，仅涉及团队 Web 时覆盖手机断点。
- **长列表或连续动效改动**：补充实测受影响场景帧时间，检查抖动、闪烁、意外重排与溢出。当前环境无法启动真实应用窗口时，必须如实标明静态检查范围与未实机验收项。

## 全项目体验或动效专项整改流程

仅在用户显式发起“全项目体验/动效专项整改”时触发；普通局部 UI 或动效调整按常规开发与分级验收执行。

1. 自行走查全项目并直接修复确认的问题；如需引入异构外部模型担任顾问，按 `agent-cast` 规则先征得用户同意或由用户点名后再调用（避开当前主助手自身）。
2. 打开实际应用，按前端验收要求走完受影响流程，覆盖常用操作、撤销、中途再操作与异常反馈。
3. 经用户同意调用独立异构模型审查改动和验收结果；修复确认的问题并复验。
4. 通过适用的生产检查后，默认停在本地检查通过与提交/合并清单待确认；仅当用户在本次任务中已明确授权发布分支与合并上线时，才执行合并发布并确认结果。
