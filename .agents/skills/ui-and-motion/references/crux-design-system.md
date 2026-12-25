# Crux 视觉、样式与文案硬契约

本文件汇聚 `AGENTS.md`、`DESIGN.md`、`.trellis/spec/frontend/design-principles.md`、`css-design.md`、`components.md`、`my-ui-module.md`、`brand-system.md` 与 `scripts/check-design-system.mjs` 的核心工程约束。凡涉及任何样式、布局、组件与文案修改，直接按本文件落地。

## 一、界面文案红线与「视觉/动效替代文字」实战库

产品界面默认严禁一切解释性文字描述（白名单制）。仅保留四类文字：
1. **真实业务数据与对象标识**（名称、文件名、状态值、时间戳、计数）；
2. **简短操作名与字段标签**（按钮、菜单、表单短名；图标含义不明确时保留短名，不丢给 tooltip 猜）；
3. **决策前风险与权限告知**（数据丢失、权限变更、不可逆后果）；
4. **可操作错误反馈**（简短失败原因 + 直接恢复操作；原始错误码与堆栈默认折叠按需展开）。

### 删掉描述文字后，用什么替代？

| 过去常见的冗余描述（一律删除） | 用视觉结构与动效直接表达 |
| --- | --- |
| 页面头部副标题（“在此管理您的所有集成与凭据”） | 页头仅保留图标 + 页面名称 + 必要主/次操作；真实分组与对象状态说明页面用途 |
| 卡片/设置项下方一整段使用说明 | 保留 `my-item-title` + 控件本身（开关、分段器、数值、状态徽标）；极低频帮助收进显式 info 图标悬停/聚焦或按需展开 |
| “点击展开详情 / 收起内容” | 单枚 `<ChevronRight>` `90deg` 旋转 + `<DisclosureGrid mode="flow\|reveal">` 展开/收拢 |
| 输入框 `placeholder` 写规则教程 | 编写器统一 `说说你的想法…`；搜索框仅简短对象名（如 `搜索模型`）；校验规则仅在触发失败时就地指出卡点 |
| “正在保存 / 正在连接，请稍候” | 按钮保持等宽 + `aria-busy` + `disabled` + 语义短态（如 `保存中…`）；AI 执行态用 `AgentActivityMark` + `<ShimmerText>` + `my-phase-swap` |
| 常驻成功段落（“连接测试已通过，配置已生效”） | 短促 `<CopyMorphIcon>` / `my-check-draw` + `420ms` 淡绿确认微闪或紧凑状态图标 + 屏幕阅读器播报 |
| “长按确认以防误操作” | `<HoldToConfirmButton>` `420ms` 外圈描边与内底蓄能进度条 |
| “拖拽此处可调整思考强度/面板宽度” | 物理凹槽、刻度落点与凸起滑块（`EffortDetentFader`）+ 直接跟手反馈；分隔线光标与按住实时跟手 |
| “当前为空，请点击下方按钮新建一个项目” | `<EmptyState>` 极简双层纸页矢量图（悬停/聚焦主按钮时纸页轻柔扇形探出）+ 简短真实状态 + 唯一主操作 |
| “已筛选出 N 条记录，点击标签可取消筛选” | `.my-filter-chip` 芯片（`160ms` 进 / `130ms` 退）自带 `×` + 顶栏 `筛选` 按钮由 `ghost` 升为 `surface` 并显示计数 |
| “禁用原因：必须先输入标题” 常驻在按钮下方 | 禁用态气泡直指卡点；按下 `Ctrl+Enter`/`⌘Enter` 拦截时标记 `aria-invalid` + `my-shake-anim` 轻抖并把焦点拉回首个缺失字段 |

> 业务界面优先展示可识别短名；完整路径、Git Commit 哈希、内部命令标识收纳到详情或采用中间截断（如 `src/.../PageLayout.tsx`），同名项仅在次级位置补充最小必要父级来源。

## 二、三套正式主题、四层表面阶梯与色彩纪律

- **唯一令牌源**：所有主题色、字阶、间距、圆角、阴影、动效仅声明于 `packages/workspace-ui/src/styles/my-tokens.css`。严禁在业务 CSS 写 `#hex`、`rgb()`、`hsl()`，严禁写 `bg-my-accent/20` 等透明后缀（改用语义 subtle/hover 角色）。
- **三套正式主题**：
  - `light`（清透纸白，严格 `R = G = B`）：`#f5f5f5` shell → `#f9f9f9` sidebar → `#ffffff` canvas / panel / input，主字 `#141414`，双层微阴影 + `rgba(0,0,0,0.06)` 1px 发丝边。
  - `dark`（中性炭黑，严格 `R = G = B` 护眼防眩光）：`#121212` shell → `#161616` sidebar / input → `#1b1b1b` canvas → `#222222` panel → `#262626` panel-header → `#2a2a2a` elevated / layer-3；主字 `#e6e6e6`（聊天正文 `#e2e2e2`）、次字 `#b8b8b8`、弱字 `#9e9e9e`；顶边轻微光 `--my-surface-rim`（`6%` 白），禁止外缘白圈。
  - `midnight`（曜夜冷蓝岩灰，保留 `html.dark` 与 `color-scheme: dark`）：`#121317` shell → `#17191f` sidebar / input → `#1c1e24` canvas → `#21242c` composer → `#24272f` panel → `#2a2d36` panel-header → `#2f323c` elevated / layer-3；主字 `#f3f4f7`、次字 `#b8bcc8`、弱字 `#9a9fae`；冷白 `8%` 发丝边 + `11%` 顶边微光 + 高反差冷白主按钮 `#fafafb`/`#0a0b0d`。
- **表面防倒挂与不透明浮层**：
  - 严禁在 `bg-panel` / `bg-layer-2` 卡片内部倒挂使用更暗的 `bg-layer-1`；卡片内部图标槽与抬升微组件统一使用 `bg-layer-3`。
  - 弹出菜单、模态弹窗、Tooltip、Toast、详情抽屉统一采用不透明实色表面（`bg-elevated` / `bg-panel`）+ `1px` 发丝边 + 主题阴影；**严禁在全视口遮罩和 `sticky` 表头上使用 `backdrop-filter`**。
- **95% 中性 + ≤ 5% 点睛色**：
  - 主操作是纯平中性反差色（禁用拟物渐变与高光顶边）。绿、蓝、橙、红仅用于成功/信息/警告/危险语义或用户自定义标签，不作全局品牌色。
  - 监控、配额、用量、图表直接消费扩展语义令牌：四档健康仪表 `--my-meter-{healthy,steady,caution,critical}`、智能体/遥测扩展色 `--my-*-violet-*` / `--my-*-teal-*`、图表色阶 `--my-chart-1..6` 与 `--my-heat-1..4`。
  - **严禁彩色左边条**：通知、结果卡、错误、警告、选中项与 Diff 行严禁使用彩色左边框或伪元素彩条；靠语义图标/文字与轻微底面表达严重度。

## 三、W0–W4 视觉轻重体系与防“框中框”铁律

以左侧上下文导航（`400` 字重 + 次墨色 + 无底无框 + 图标退半档）为全应用轻重基线：

| 级别 | 视觉特征 | 承担角色 | 预算 / 约束 |
| --- | --- | --- | --- |
| **W0 · 退让层** | 无底无框、`11–12px` / `400`、`txt-tertiary`、`icon-tertiary` | 时间戳、编号、侧栏分组头、快捷键角标、禁用态 | 20%–30% |
| **W1 · 秩序层** | 默认无底无框（悬停 `5%` 淡底）、`13–14px` / `400`、`txt-secondary` | 常规导航、正文、顶栏 `筛选`/`显示` 等 `ghost` 按钮、行内次操作 | 50%–60% |
| **W2 · 结构层** | `1px` 发丝边或微底面、`13px` / `400`（选中导航/Tab 与分组头升 `500`） | 选中导航/Tab、输入框、静态面板与卡片、`outline`/`surface` 按钮、条目名 | 15%–20% |
| **W3 · 轻强调层** | 微浮键帽（`--my-button-soft-*`）、`13px` / `400`、`txt-primary` | 工作区顶栏常驻创建（`+ 新建任务`）、卡片主操作 | ≤ 5%；禁用 `#ededed` 选中灰充当主按钮 |
| **W4 · 焦点层** | 纯平高反差实心（`primary` / `danger`）、`500` | 弹窗提交、表单保存、空状态唯一 CTA、高危审批闸门 | **每屏严格 ≤ 1 枚**；右侧抽屉打开时列表顶栏主按钮自动降级为 `outline` |

- **页面顶栏（`PageHeader`）配对**：整排控件统一 `size="sm"`（标准档 `28px`）与左侧 `Tabs` 等高；分段器用 `.my-segmented-sm`；辅助工具用无框 `ghost`（有激活筛选时 `筛选` 升为 `surface`，单条工具栏带显性边框/底色的辅助按钮 ≤ 1 枚）；常驻创建用 `soft` 并通过 `.my-toolbar-divider`（`1px × 14px`）与视图调节组隔开。
- **卡片与通知栏内部**：按钮统一 `size="sm"` + `12px`，以 `ghost` / `outline` 为主，至多 1 枚 `surface`/`soft`，常规卡片禁塞 `W4` 实心主按钮（高危审批卡除外）。
- **容器四级与防“框中框”**：`L0 裸内容流 → L1 静态分组（极浅色差 + 7.5% 发丝边，无阴影）→ L2 交互卡/提示栏（bg-panel + 发丝边 + shadow-raised-100）→ L3 浮层（不透明 bg-elevated + 发丝边 + shadow-overlay-200）`。单个视觉单元内同心嵌套的显性边框**严禁超过 2 层**。

## 四、排印、中文防发粗、圆角与三档密度

- **Windows DirectWrite 中文防发粗**：默认字体栈 `'Inter'`（英数字本地可变字体）+ 平台原生 CJK（`Microsoft YaHei UI` / `PingFang SC`）；思源黑体仅在 `[data-my-font='brand']` 运行时懒注入，全局 CSS 严禁急加载 `@font-face` 声明 `SourceHanSansSC`。常规正文、导航、条目主名称（`my-item-title`）、菜单项及 `ghost/outline/surface/soft` 按钮一律保持 **`400` 锐利 1px 笔画**；仅 `h1`（`600`）、展示大数字（`600`，`22–28px`）、分组头/选中导航/选中 Tab 与 W4 实心按钮（`500`）加粗。
- **图文半档亮度差与光学对齐**：同行线性图标比文字低半档（主字配 `icon-secondary`，次字配 `icon-tertiary`），悬停/激活同步提亮至 `icon-primary`；线宽统一 `1.5px`/`2px`，不对称图标做 1–2px 重心补偿。
- **数字与长文本**：所有动态数值、计时器、统计指标与编号统一 `font-variant-numeric: tabular-nums`；展示标题用 `.my-text-balance`（`text-wrap: balance`）；单行截断严禁在同一元素上混写 `block` 与 `line-clamp-*`。
- **圆角唯一契约（`check:ui` 强制检验）**：
  - 普通矩形组件、按钮、卡片、输入框、菜单、弹窗、标签统一消费 `--my-radius-base: 10px`（三档密度不变）。
  - 仅主对话编写器（Hero Composer）外层使用 `--my-radius-composer: 16px`（配 `6px` 内边距 → `10px` 内部控件同心圆角 $R_{\text{inner}} = R_{\text{outer}} - \text{Padding}$）。严禁在普通 `10px` 面板内部私自扣出 `4px`/`6px` 圆角。
  - 头像、开关、圆点、进度轨道用 `full`/`round`；拼接内侧与全屏贴边用 `0`；源码中所有 `rounded-my-*` 必须在 `tailwind.config.js` 注册。
- **三档密度（`data-my-font-size="small|standard|large"`）**：
  - UI/文档/聊天正文：`13 / 14 / 15px`（UI 行高 `1.45`、标题 `1.2`、文档 `1.6`、聊天 `1.75`）；
  - 顶栏高度：`44 / 48 / 50px`；模块栏宽度：`48 / 52 / 54px`（按钮 `32/34/36px`、图标 `16/17/18px`，线宽静息 `1.55` / 激活 `1.75`）；
  - 控件高度（小/标/大）：紧凑 `26/30/32px`、标准 `28/32/34px`、舒适 `30/34/36px`；字段高度 `32/34/36px`；
  - 侧栏默认宽度：`256 / 272 / 288px`（可拖范围 `220–400px`，双击分隔线或切密度恢复默认）；设置列宽上限：`760 / 800 / 820px`。

## 五、页面布局与核心共享组件硬规

- **两类页面布局（`PageLayout`）**：
  - `centered`：普通页面内容区上限 `1120px` + `24px` 两侧 gutter（`≤ 960px` 缩至 `16px`），`PageBody` 独占一条滚动条并保留对称滚动槽；
  - `full`：看板、表格、编辑器、对话与分栏工作区铺满可用宽高，由内部真实工作区拥有滚动条；桌面锁定视图（首页、`team`、`analytics`、`devtools`）在视口高度 `≤ 620px` 时自动释放回 `PageBody` 滚动。
  - 分栏/抽屉内卡片网格必须使用 CSS `@container` 容器查询（`container-type: inline-size`），禁止用整窗断点导致展开抽屉后错行。
- **三栏顶头对齐与品牌标志**：左侧模块栏首枚导航、上下文侧栏首行页头（`h-my-header`）与主区 `PageHeader` 严格水平对齐；顶栏品牌标志保持无框纯主色 `BrandMark`（精确居中传 `compact={false}`）+ 居中 `18px` 底部分隔线，严禁套按钮框或实心反色大块，模块栏按钮严禁加左竖条边框。
- **统一菜单与选择器（禁原生 `<select>`）**：
  - 全站下拉与操作菜单复用 `<Dropdown>` / `<ActionMenu>` / `<Select>` 及 `.my-menu-*`（`30px` 行高、`0 8px` 内边距、`6px` 外边距、垂直选项 `gap: var(--my-space-2)` 即 `2px` 间隙、`cursor: pointer`、右侧唯一对勾）。
  - `DropdownItem` 图标/徽标走 `icon`、状态后缀走 `trailing`、选中仅传 `selected`，严禁塞进 `truncate` 的 `children` 中或手写第二个 `<Check />`；条件末尾分组的 `<DropdownDivider />` 放在同一条件内防悬空线。
  - 浮层悬停用可感知 Oklab 混色（`9%` 悬停 / `8%` 选中 / `12%` 选中悬停 / `14%` 按压），严禁在 `bg-elevated` 上单用 `bg-layer-2` 当悬停底色；短 `<Select>` 菜单保持 `scrollbar-gutter: auto` 且不加 `my-fade-scroll`。
- **三层中性聚焦环**：
  - L1 无框输入（编写器、`.my-command-search`、行内编辑器）：声明 `.my-focus-none` / `data-focus-ring="none"`，零聚焦框；
  - L2 常规输入与选择器（`.my-input`、`.my-select-trigger`）：`1px` 边框提亮（`--my-border-strong-1` + `--my-focus-shadow`），禁 2px 粗框；
  - L3 独立控件/导航/菜单：仅 `:focus-visible` 显示 `1.5px` `--my-focus-ring`，鼠标点击不现黑框。
- **零布局抖动与稳定滚动槽**：
  - 使用 `.my-scrollbar`（`scrollbar-gutter: stable` + 恒定 `6px` 透明轨道，悬停仅变滑块背景色）；严禁在 `:hover/:focus/:focus-within/:focus-visible/:active` 改写 `scrollbar-width`、`scrollbar-gutter`、`overflow*`。
  - 行内编辑（显示态 ↔ 输入态）共用相同 `box-sizing`、固定高度、内边距与 `1px solid transparent` 占位边；卡片悬停快捷操作使用绝对定位 `.my-hover-actions` + 匹配底色渐隐，不挤压正文流。
  - 边缘渐隐仅用动态感知滚动位置的 `.my-fade-scroll` / `.my-fade-scroll-x`（尽头或未溢出时 100% 实色清晰，严禁静态常驻双向渐隐）。
- **弹窗表单黄金样板与命令面板**：
  - 居中弹窗用 `bg-my-panel` 承托 `bg-my-input`，横向内边距 `24px`、字段组间距 `14px`、双列间距 `12px`；标题 `14–15px/600`、控件值 `13px/400`、标签 `12px/400` 左缩进 `2px` 距控件 `6px`；多行文本框 `resize-none` + `.my-scrollbar`；扩展字段默认折叠，确保核心字段一屏无滚动呈现。
  - 全局与工作区命令面板统一复用 `CommandPaletteSurface` + `<Modal open={...} bare>`（分类 `Tabs`、实体 `Tab` 钻取胶囊、宽屏 `≥ 900px` 右侧 `268px` 悬浮预览卡与 `ResizeObserver` `170ms` 高度平滑过渡）。
- **真实品牌图标**：执行引擎与外部集成用 `ToolBrandIcon` / `AppBrandIcon`；彩色 SVG 内部符号显式填色（忌 `evenodd` 镂空透底），白底彩色图标在暗色列表行置入 `.collab-brand-badge[data-tone='plate']`，严禁 `opacity-65` 压脏。

## 六、`npm run check:ui` 自动化门禁自检清单

提交任何前端修改前，确保以下静态门禁全部零违规：
1. 仅声明的宿主根使用 `.my-root`，页面内无嵌套 `.my-root`；源码中无裸 HTML `<select>`。
2. `sticky` 表头与全视口遮罩无 `backdrop-blur` / `backdrop-filter`；无彩色左边框或彩色伪元素左边条。
3. 无旧 `--leaf-*` / `bg-leaf`、无 `@fontsource-variable/inter`、无全局 `@font-face` 急加载 `SourceHanSansSC`、无 `text-[Npx]` / `rounded-[Npx]` / 未注册 `rounded-my-*` / 内联非规范 `borderRadius`。
4. 共享样式表无硬编码 `#hex` / `rgb()` / `hsl()`；所有 `var(--my-*)` 均已声明且三主题完整对齐（`midnight` 覆盖 `dark` 全部键）。
5. 所有 `--my-motion-*`、`--my-ease-*` 与 `--my-*radius*` 仅声明于 `my-tokens.css`；`MOTION.md`、`my-tokens.css`、`presence.ts` 三端 1:1 对账。
6. 无悬空 `animation` keyframe；进场 keyframe 终态为 `transform: none`；零抖动按压令牌锁定（`0px` / `1`）且标准按钮 `:active` 无 `transform`/`scale`；交互伪类无 `overflow` / `scrollbar-*` 改写。
