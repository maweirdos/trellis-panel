---
name: "Crux Motion System"
description: "Crux 全平台（桌面端、团队 Web、共享 workspace-ui）统一动效令牌、触感契约、渲染防抖红线与品牌生命动效规范。所有数值由 npm run check:ui 与 my-tokens.css、presence.ts 强制对账。"
durations:
  motion-press: "45ms"
  dur-micro: "105ms"
  motion-exit: "130ms"
  motion-fast: "160ms"
  motion-page: "185ms"
  motion-reveal: "210ms"
  motion-normal: "220ms"
  motion-disclosure: "230ms"
  motion-clamp: "280ms"
  motion-slow: "320ms"
  motion-feedback: "420ms"
  motion-sweep: "1550ms"
  motion-attention: "1800ms"
  motion-shimmer: "1900ms"
  motion-signal: "2200ms"
  motion-preview-short: "2800ms"
  motion-preview: "3800ms"
easings:
  ease-standard: "cubic-bezier(0.2, 0, 0, 1)"
  ease-out: "cubic-bezier(0.22, 1, 0.36, 1)"
  ease-spring: "cubic-bezier(0.16, 1, 0.3, 1)"
  ease-spring-subtle: "cubic-bezier(0.34, 1.32, 0.64, 1)"
  ease-snappy: "cubic-bezier(0.2, 0.85, 0.25, 1)"
  ease-exit: "cubic-bezier(0.4, 0, 1, 1)"
shifts:
  motion-shift-xs: "4px"
  motion-shift-sm: "7px"
  motion-shift-md: "12px"
  motion-shift-drawer: "24px"
scales:
  motion-pop-scale: "0.965"
  motion-modal-scale: "0.968"
  motion-tooltip-scale: "0.97"
thresholds:
  motion-loading-delay: "140ms"
  motion-hold-confirm: "420ms"
tactile:
  tactile-press-y: "0px"
  tactile-press-scale: "1"
  control-press-scale: "1"
  icon-hover-scale: "1"
---

# Crux 动效与触感规范 (MOTION.md)

本文件与 [DESIGN.md](DESIGN.md) 同级，是 Crux 全平台（Electron 桌面端、团队 Web 与共享 `workspace-ui`）动效时长、缓动曲线、位移幅度、按键触感与渲染防抖的**唯一权威契约**。所有 CSS 变量定义于 [my-tokens.css](packages/workspace-ui/src/styles/my-tokens.css)，所有 TypeScript 时长常量定义于 [presence.ts](packages/workspace-ui/src/controls/presence.ts)，由 `npm run check:ui`（[check-design-system.mjs](scripts/check-design-system.mjs)）强制与本文件 YAML frontmatter 1:1 对账。

---

## 1. 核心原则（克制但清晰可感知，绝不做反向优化）

1. **只服务空间因果与状态确认，不做表演**：动效用来交代浮层从哪来、折叠往哪去、页面已切好、危险操作已确认，不为炫技增加等待或噪音。
2. **零抖动按压，杜绝反向优化**：普通按钮、图标按钮、导航项与可点击卡片在 `:active` 与 `:hover` 时**严禁施加 `translateY` 位移或 `scale` 缩放**（避免 Windows ClearType 文字重采样发虚、边缘跳动与快点微颤），改用 `45ms` 瞬时底色沉降与阴影收平，松手 `160ms` 柔和回弹。
3. **进柔退快有呼吸**：进场使用 `160ms–230ms` 顺滑减速建立明确手感，退场压缩至 `130ms` 加速收口，绝不拖沓、绝不阻断下一次操作。
4. **文档流与虚拟列表分治**：常规文档流使用 CSS Grid `0fr ↔ 1fr` 推动兄弟节点同步滑移；`LegendList` 等 `position: absolute` 虚拟列表顶层行严禁动画容器高度，改用单帧定稿高度 + 纯 GPU 淡滑入场。
5. **ClearType 与 Sticky 安全**：所有进场 `@keyframes` 终点必须归零至 `transform: none`，并使用 `backwards` 或省略 fill-mode，禁止 `forwards` 锁死合成层导致中文字体发虚或截断内部 `position: sticky`。
6. **全程可打断与无障碍降级**：任意时刻反向操作自然接续；系统开启 `prefers-reduced-motion: reduce` 时全部过渡与循环动效收敛为即时直切，业务流程不依赖 `animationend` / `transitionend` 推进状态。

---

## 2. 令牌分层与单源架构

| 层级 | 文件位置 | 职责 |
| --- | --- | --- |
| **规范契约层** | `MOTION.md` | YAML frontmatter 声明全套标准动效令牌与原则，`check:ui` 静态校验基准 |
| **CSS 令牌唯一源** | `packages/workspace-ui/src/styles/my-tokens.css` | 声明全部 `--my-motion-*`、`--my-dur-micro`、`--my-ease-*`、`--my-tactile-*`、`--my-shadow-pressed` |
| **TS 常量与双态钩子** | `packages/workspace-ui/src/controls/presence.ts` | 导出 `MOTION_*_MS`、`usePresence`、`prefersReducedMotion`（桌面端由 `src/renderer/src/my/motion.ts` 重导出并补充窗口编排） |
| **共享动效样式层** | `packages/workspace-ui/src/styles/my-motion.css` | 桌面端与团队 Web 共用：Modal、Pop、Tooltip、DisclosureGrid、ContentClamp、LazyStage/PageLoading、Switch、Checkbox、Segmented、Tabs、AI 思考扫光、工具微叙事、滚动数字、同步骨架屏、图标形态切换、光枕跟随、连接心跳、交互式空状态、Diff 折叠确认与 Reduced-Motion 守卫 |
| **共享动效原语层** | `packages/workspace-ui/src/controls/motion-primitives.tsx` | 零新增依赖 React 原语与钩子：`NumberTicker`、`useSmoothValue`、`useFlipList`、`useGlideHighlight`、`CopyMorphIcon`、`FavoriteStar`、`ShimmerText`、`SkeletonGroup`/`SkeletonBlock`、`ContextMapBar` |
| **桌面端扩展动效层** | `src/renderer/src/my/my-motion.css` | 仅承载桌面端专属：True Crossfade 双页叠化、顶部 2px 流光条、窗口最小化/最大化/失焦、任务右侧抽屉、命令面板高度过渡与光枕跟焦、预览定焦 |
| **品牌几何动效层** | `src/renderer/src/my/BrandMotion.tsx` + `brand-motion.css` + `resources/brand/geometry.json` | 36 颗持久像素块在 `observe / c / loading / waiting` 四态间无缝变形重组 |
| **Tailwind 工具映射** | `tailwind.config.js` | 将 `duration-{press,micro,exit,fast,page,reveal,normal,disclosure,clamp,slow}` 与 `ease-{standard,out,spring,snappy,exit}` 映射至同一套 CSS 令牌 |

---

## 3. 完整动效令牌字典

### 3.1 时长阶梯（Durations）

| CSS Token | 标准值 | TS 常量（`presence.ts`） | 典型场景 |
| --- | --- | --- | --- |
| `--my-motion-press` | `45ms` | `MOTION_PRESS_MS` | 按钮/图标/卡片 `:active` 瞬时底色沉降与微阴影收平（瞬发触感，不拖泥带水） |
| `--my-dur-micro` | `105ms` | `MOTION_MICRO_MS` | Switch 滑块按压伸展、微状态响应 |
| `--my-motion-exit` | `130ms` | `MOTION_EXIT_MS` | 弹窗、抽屉、下拉菜单、命令面板、窗口隐藏退场（快于进场，干脆收口） |
| `--my-motion-fast` | `160ms` | `MOTION_FAST_MS` | 悬停底色/边框、Dropdown/Popover/Tooltip 进场、同域子视图淡入、松手回弹 |
| `--my-motion-page` | `185ms` | `MOTION_PAGE_MS` | 一级模块零位移 True Crossfade 双页光学叠化、顶部命令面板进场、Toast 槽位收拢 |
| `--my-motion-reveal` | `210ms` | `MOTION_REVEAL_MS` | 虚拟列表（`LegendList`）顶层展开块的纯合成层淡滑入场（`DisclosureGrid mode="reveal"`） |
| `--my-motion-normal` | `220ms` | `MOTION_NORMAL_MS` | 居中弹窗进场、右侧任务详情抽屉滑入、左右推拉侧栏、Segmented/Tabs 弹簧底托 |
| `--my-motion-disclosure` | `230ms` | `MOTION_DISCLOSURE_MS` | 文档流纵向折叠展开（`DisclosureGrid mode="flow"`，`0fr ↔ 1fr`）与箭头 `90deg` 旋转 |
| `--my-motion-clamp` | `280ms` | `MOTION_CLAMP_MS` | 长内容渐隐截断展开（`ContentClamp` `max-height` 展高与柔光淡出） |
| `--my-motion-slow` | `320ms` | `MOTION_SLOW_MS` | 品牌 36 像素四态变形基数（`× 1.5 = 480ms`）与大面积布局过渡 |
| `--my-motion-feedback` | `420ms` | CSS | 已完成的操作或已采纳的改动短暂亮起，结束时还原所在行的底色 |
| `--my-motion-sweep` | `1550ms` | CSS | 同一区域的骨架和运行轨迹共享扫光周期 |
| `--my-motion-attention` | `1800ms` | `MOTION_ATTENTION_MS` | 指向特定评论时的短暂定位、状态提醒 |
| `--my-motion-shimmer` | `1900ms` | CSS | 运行中的文字柔光 |
| `--my-motion-signal` | `2200ms` | CSS | 在线信号，重新连接与短周期指示取半周期 |
| `--my-motion-preview-short` | `2800ms` | CSS | 单步预演的完整周期，含停留时间 |
| `--my-motion-preview` | `3800ms` | CSS | 多步预演的完整周期，含静驻终态。表单和按钮始终可用 |

### 3.2 缓动曲线（Easings）

| CSS Token | 曲线定义 | 适用场景 |
| --- | --- | --- |
| `--my-ease-standard` | `cubic-bezier(0.2, 0, 0, 1)` | 折叠展开、内容解裁切、虚拟列表淡滑、顶部流光进度条（尾段磁吸稳落，零过冲） |
| `--my-ease-out` | `cubic-bezier(0.22, 1, 0.36, 1)` | 颜色/边框/阴影过渡、切页叠化、侧栏收折、品牌像素走位 |
| `--my-ease-spring` | `cubic-bezier(0.16, 1, 0.3, 1)` | 弹窗、下拉菜单、Tooltip、右侧抽屉、Segmented/Tabs 滑动底托（干脆有张力，无弹性回弹） |
| `--my-ease-spring-subtle` | `cubic-bezier(0.34, 1.32, 0.64, 1)` | **仅限**成功通知图标、星标收藏等微小庆祝性图形轻弹；严禁用于按钮、卡片、列表或弹窗 |
| `--my-ease-snappy` | `cubic-bezier(0.2, 0.85, 0.25, 1)` | Switch 滑块微拉伸、长按确认中途回撤 |
| `--my-ease-exit` | `cubic-bezier(0.4, 0, 1, 1)` | 所有浮层、弹窗、抽屉、遮罩与窗口退场（加速收尾） |

### 3.3 位移、缩放、阈值与零抖动触感（Shifts / Scales / Thresholds / Tactile）

| CSS Token | 标准值 | 用途与边界 |
| --- | --- | --- |
| `--my-motion-shift-xs` | `4px` | Tooltip 方向偏置、文档流折叠内容微滑、命令面板预览定焦 |
| `--my-motion-shift-sm` | `7px` | Dropdown / Popover 方向偏置、虚拟列表顶层 `my-reveal-in` 滑入 |
| `--my-motion-shift-md` | `12px` | 居中 Modal 与 Toast 入场上浮距离 |
| `--my-motion-shift-drawer` | `24px` | 右侧任务详情抽屉入场/退场水平滑移距离 |
| `--my-motion-pop-scale` | `0.965` | Dropdown / Popover / Toast 进场起始微缩比（终态 `transform: none`） |
| `--my-motion-modal-scale` | `0.968` | 居中 Modal 进场起始微缩比（终态 `transform: none`） |
| `--my-motion-tooltip-scale` | `0.97` | Tooltip 进场起始微缩比（终态 `transform: none`） |
| `--my-motion-loading-delay` | `140ms` | 防闪烁加载阈值：快于 `140ms` 的请求/路由不显转圈或流光条 |
| `--my-motion-hold-confirm` | `420ms` | 高危不可逆操作的物理长按蓄能时长（`HoldToConfirmButton` / `my-hold-confirm-btn`） |
| `--my-tactile-press-y` | `0px` | 锁定零纵向位移，彻底消除按钮按压跳动与边缘脱靶 |
| `--my-tactile-press-scale` | `1` | 锁定零按压缩放，彻底消除 Windows ClearType 文字重采样发虚与轻颤 |
| `--my-control-press-scale` | `1` | 兼容旧变量引用，锁定零按压缩放 |
| `--my-icon-hover-scale` | `1` | 锁定零图标悬停放大跳变，消除 `hover放大 → active缩回` 双向颤动 |
| `--my-shadow-pressed` | 主题适配内收微影 | 随 `light / dark / midnight` 切换，为带微浮影的按钮提供真实机械下沉感 |

---

## 4. 六档交互场景标准配对

| 场景类别 | 推荐组合 | 共享原语 / 类名 | 明确禁止 |
| --- | --- | --- | --- |
| **1. 按钮与控件按压** | `background` / `border` / `box-shadow`：按下 `45ms`（`--my-motion-press`），松手 `160ms var(--my-ease-out)` | `.my-control`、`.my-icon-control`、`.my-composer-control`、`.my-module-button`、`.my-segment`、`.my-tab` | 禁止 `:active` 使用 `scale()` 或 `translateY()`；禁止在激活/选中态改变 `font-weight` 引起宽度微跳 |
| **2. 高频状态控件** | `Switch` 滑块 `160ms spring` + 按住 `+3px` 液态拉伸；`Checkbox` 对勾 `my-check-draw`；`Segmented`/`Tabs` 底托 `220ms spring` | `.my-switch`、`.my-checkbox`、`.my-segmented-indicator`、`.my-tabs-indicator` | 禁止对 checkbox 外框施加 `:active scale()` 抖动；禁止禁用状态下播放悬停/按压反馈 |
| **3. 文档流折叠** | `grid-template-rows: 0fr ↔ 1fr` + `opacity` + 内部 `4px → none` 轻滑，`230ms standard`；箭头 `90deg` | `<DisclosureGrid mode="flow">`、`.my-disclosure` | 列表分组超过 **40 行** 时关闭高度过渡；禁止在触发器展开/收起之间改变 `padding`、`border-width`、`width` 或 `container-type` |
| **4. 虚拟列表展开** | 单帧定稿布局高度 + 纯合成层 `my-reveal-in`（`opacity 0→1` + `-7px → none`，`210ms standard`，无 `forwards`） | `<DisclosureGrid mode="reveal">`、`.my-disclosure-reveal` | 严禁在 `LegendList` 顶层行使用 `0fr ↔ 1fr` 高度动画（会造成 1–2 帧重叠抖动） |
| **5. 长内容解裁切** | `max-height` 由预览高度平滑展至真实高度（`280ms standard`），底部柔光淡出，按钮栏 `1fr → 0fr` 同步收拢 | `<ContentClamp>`、`.my-clamp` | 禁止硬切 `max-height: none` 导致下方消息瞬间跳走 |
| **6. 浮层、抽屉、懒加载与路由** | Dropdown/Tooltip `160ms spring` 进 / `130ms exit` 退；Modal/Drawer `220ms spring` 进 / `130ms exit` 退；一级热切 `185ms` 零位移 True Crossfade；冷加载/异步就绪经 `<LazyStage>`：加载层 `130ms exit` 柔和退场（`pointer-events: none`），一级页 `220ms` 零位移光学溶解、二级子视图 `210ms` `7px → none` 轻升定焦 | `usePresence`、`LazyStage`、`Modal`、`Dropdown`、`Tooltip`、`.my-task-surface`、`.my-route-stage` | 禁止外层 `if (!open) return null` 绕过退场动画；禁止加载完毕硬切闪现内容；禁止全屏遮罩与吸顶头使用 `backdrop-filter`；禁止整窗缩放或整页上下漂移 |

---

## 5. AI 工作台与高频微交互动效契约（零新增依赖）

在原有容器进退场与基础控件微交互之上，Crux 针对 AI Agent 运行、流式对话、审阅确认与高频桌面操作补充以下共享动效契约。所有动效均基于纯 CSS 令牌与轻量 React/WAAPI 实现，严格遵守零抖动按键、ClearType 终态 `transform: none` 与 `prefers-reduced-motion: reduce` 瞬切降级：

| 场景原语 | 动效机制与参数 | 共享原语 / 类名 | 约束与融合边界 |
| --- | --- | --- | --- |
| **AI 思考与阶段切换** | 保留 Crux 品牌 `AgentActivityMark`；运行态文案施加 `1900ms linear` 柔光扫过，阶段文案切换时执行 `my-phase-in`（`185ms spring`，`--my-motion-shift-xs`（4px）→ `none`）无布局跳动衔接 | 外层 `.my-phase-swap`、内层 `<ShimmerText>` / `.my-shimmer-text` | 等待人工确认态（`data-waiting`）通过 `ShimmerText active={false}` 关闭扫光以免分散决策注意力 |
| **工具调用与执行轨迹** | 运行态头部施加克制 `1550ms standard` 横向微扫光；由 `running → completed` 切换时播放一笔对勾绘制（`my-check-draw` `160ms spring`）与 `420ms` 淡绿确认微闪；轨道随新步骤向下绘出（`220ms out`），实时窗口内留存步骤由 `useFlipList` 上移 | `.my-work-running-sweep`、`.my-work-done-flash`、`.my-check-draw` | 虚拟列表顶层行严禁动画高度，只做纯合成层扫光与底色渐变 |
| **里程表滚动数字 & 平滑插值** | 数字变化按位竖向滚轮翻转（`320ms spring` + `tabular-nums`）；连续指标条使用临界阻尼弹簧插值（`useSmoothValue`），高频更新或中途反向时自然继承当前速度 | `<NumberTicker>`、`useSmoothValue`、`.my-ticker` | 超过 12 位的长哈希/编号禁用滚轮；`reduced-motion` 下直出文本 |
| **全局同步扫光骨架屏** | 整组局部骨架块共享同一道容器级 `1550ms standard` 光波横扫，避免各块独立闪烁造成视觉噪点 | `<SkeletonGroup>`、`<SkeletonBlock>`、`.my-skeleton-group` | 整页冷加载仍优先使用品牌 `<PageLoading>` + `<LazyStage>` |
| **审批确认与通知栈** | 审批卡片入场 `210ms standard` 轻升定焦，提交决策后保留短促语义确认态再交接；前台通知沿用现有 `my-toast-slot`（`1fr ↔ 0fr` 收拢 + 倒计时条 + 悬停暂停） | `.my-decision-enter`、`.my-toast-slot`、`.my-notification-progress` | 不采用遮挡点击的强制重叠隐藏栈，确保键盘焦点与详情展开稳定 |
| **非虚拟列表 FLIP 空间让位** | 看板卡片跨列、会话置顶/筛选重排时，通过 `getBoundingClientRect` 差值与 WAAPI `translate3d(dx, dy, 0) → none`（`220ms spring`）实现周边元素平滑让位 | `useFlipList` | **仅限非虚拟列表**（看板列、侧栏分组、精选列表）；严禁对 `LegendList` 顶层行使用 |
| **流式正文柔显 & 跟底胶囊** | 流式输出新块 `160ms out` 轻柔显现（终态无滤镜、无位移）；离开底部时「回到最新消息」胶囊经 `usePresence` 双态弹出（`220ms spring` 进 / `130ms exit` 退） | `.my-stream-reveal`、`.my-jump-pill` | 胶囊保留 `AgentActivityMark` 与实时步骤摘要，点击滚底在远距离时自动跳过冗长平滑滚动 |
| **多步执行计划与连线进度** | 顶部细丝进度条按 `320ms spring` 推进；步骤间竖向连线随完成状态自顶向下顺流点亮（`scaleY 0 → 1` `230ms standard`）；完成节点对勾触发 `my-check-draw` | `.my-plan-progress-fill`、`.my-plan-connector` | 复用现有 `ConversationHeaderPlanMenu` 与 `ConversationPlanProgress` 结构 |
| **上下文构成动态树图** | 分段占比按 `320ms spring` 平滑伸缩（`flex-grow` 过渡），悬停任一分段时其余分段柔和降噪至 `0.38` 透明度凸显当前焦点 | `<ContextMapBar>`、`.my-context-map` | 任一分段最小可见宽度不遮挡点击，颜色全由主题语义令牌派生 |
| **图标微形态切换** | 按钮外壳遵守零抖动红线；内部剪贴板↔对勾通过 `160ms out / 210ms spring` 交叉淡缩与对勾绘制完成形态交接；星标只在同一对象由未收藏转为已收藏时用 `--my-motion-slow` 轻弹 | `<CopyMorphIcon>`、`<FavoriteStar>`、`.my-icon-morph`、`.my-star-pop` | 严禁对按钮外框施加 `:active scale()` |
| **子 Agent 错峰与耗时条** | 多子代理/关联线程列表支持 `45ms` 步进错峰入场（上限 6 项，防长列表延迟）；运行态耗时条平滑伸展，整组可一键折叠 | `.my-stagger-item` | 错峰延迟总和不超过 `270ms`，不阻塞用户操作 |
| **长按蓄能 & 筛选芯片** | `HoldToConfirmButton` 保持 `420ms` 线性蓄能（外圈描边 + 内底推进条双重反馈），中途松手以 `160ms snappy` 敏捷回撤；筛选芯片增删以 `160ms spring` 进 / `130ms exit` 退 | `HoldToConfirmButton`、`.my-filter-chip` | 支持键盘 `Space/Enter` 长按；`reduced-motion` 下仍保持计时确认安全阀，仅省去进度过渡 |
| **菜单 / 命令面板光枕跟随** | 共享微底色滑枕（`.my-glide-pill`）以 `160ms spring` 跟随鼠标悬停与 `↑/↓` 键盘选中项，离开列表时 `130ms out` 柔隐 | `useGlideHighlight`、`.my-glide-pill` | 列表容器须 `position: relative`，选中项自身背景透明让位给滑枕 |
| **编写器发停形变 & 附件槽** | 发送箭头与停止方块在切换时执行 `210ms spring` 交叉淡转形变，停止态附克制运行环；附件条以 `0fr ↔ 1fr`（`230ms standard`）平滑撑开/收拢，芯片柔入 | `.my-composer-action-morph`、`.my-attach-tray`、`.my-attach-chip` | 保留发送/停止图标按钮默认无外框与实心底框规范 |
| **Diff 逐块确认与折叠** | 采纳变更时删除行以 `230ms standard`（`1fr → 0fr`）平滑折叠收拢，保留行执行 `420ms` `.my-diff-accept-flash` 淡绿确认微光；保存预览弹窗统一走 `Modal` 双态进退场 | `.my-diff-line-collapse`、`.my-diff-accept-flash` | 严禁裸 `animate-fade-in` 绕过 `usePresence` 退场 |
| **连接心跳信号** | 统一 `KnockIndicator` 与网关状态灯语义：在线慢呼吸（`2200ms out`）、重连/待批准敏捷琥珀脉冲（`1100ms out`）、离线静止红点 | `KnockIndicator`、`.my-signal-pulse` | 离屏或 `prefers-reduced-motion` 时立即停止脉冲循环 |
| **交互式极简空状态** | 默认 `EmptyState` 使用纯主题色极简双层纸页矢量图；悬停或聚焦操作按钮时纸页轻柔扇形探出（`220ms spring`），静息终态归位无抖动 | `EmptyState`、`.my-empty-folder` | 传入自定义 `icon` 时保留调用方图标不做干扰 |
| **表意与结果预演动效** | 面向去掉文字后仍难一眼看懂意图或选项差异的界面：采用产品同源令牌与几何语法（虚实线、空实心、连断、节点形变与阻断符），以「起点 → 推进 → 形变确认 → 停顿留白」演练因果；遵循混合节奏（切项演 1 遍后静驻终态，悬停/聚焦控制项或图示时温和循环），杜绝死板蚂蚁线与卡通插画 | 业务专用预演原语（如 `GitDeliveryGraph`） | 仅在真有理解门槛时紧凑启用（不挤占主内容区）；围绕真实对象标识且不因预演触发额外重型 I/O；`reduced-motion` 下取消循环仅留清晰静帧终态 |

---

### 5.1 结果反馈与可逆过渡

- `Modal`、`Dropdown`、`Tooltip` 与抽屉把呈现状态交给 `usePresence`。关闭时释放交互，保留原节点和位置至 `MOTION_EXIT_MS`。同一对象在退场中重开时，依靠 `@starting-style` 和可逆过渡从当前画面继续。切换所属项目或账号时优先隔离原内容。
- `TaskLinkResult` 只接收已经关联成功的任务。对话和任务图标在固定图形内合拢，弧线用 `--my-motion-slow` 成形。预选、等待及结果未知保留各自的业务状态。
- `ComposerAttachments` 只在用户明确移除且操作成功时让关闭图标局部消散，颗粒颜色继承原按钮，生命周期限制为 `--my-motion-normal`。邻项让位交给 `useFlipList`。发送清空、失败、取消、切换草稿跳过消散。
- `FavoriteStar` 按对象标识复用。同一对象首次显示已收藏状态时静止，后续由未收藏变为已收藏时仅图标压缩、舒展、停稳。文字、外框、命中区固定。
- `.my-jump-pill` 承担胶囊的进退场。`ConversationTimeline` 的回底入口单独测量、裁切活动摘要，让回底箭头留在原位。运行态随真实阶段变化，等待确认和停止时停止扫光。

具体场景取舍与降级见 [Crux 场景动效](.agents/skills/ui-and-motion/references/signature-motion.md)。

## 6. Crux 品牌 36 像素四态动效契约

品牌动态标志严格以 `resources/brand/geometry.json` 为唯一几何源，由 `BrandMotion.tsx` 与 `brand-motion.css` 渲染，**36 颗持久像素块常驻 DOM 通过 CSS `transform` 变形**，禁止另画简化占位图标替代：

- **`observe`（观察态）**：32 颗外围像素构成观察者轮廓，中央 4 颗核心像素眼（`a-0-0..a-1-1`）以 `4200ms var(--my-ease-standard)` 做 `±3.5px` 轻缓左右环视。
- **`c`（C 字形）**：36 颗像素无缝重组为 Crux **`C`** 字形并静息落地，零循环动画。
- **`loading`（载入态）**：36 颗像素收敛为 4 组 2×2 方块（重叠像素渐隐），按 `clockwiseIndex * 400ms` 顺时针扫亮（`1600ms linear`）。
- **`waiting`（等待态）**：4 组 2×2 方块展开为一排 4 颗等待指示块，按 `index * 400ms` 节拍依次轻跳 `-8px`（`1800ms var(--my-ease-standard)`）。
- 尺寸 `≤ 24px` 时启用 `crispEdges` + `compactCell()` 整像素网格对齐；`> 24px` 启用 `geometricPrecision` + `rx: 1.5`；离屏或页面隐藏时由 `observeBrandMotion` 自动暂停播放。

---

## 7. 工程防抖与自动化守卫（`npm run check:ui`）

[check-design-system.mjs](scripts/check-design-system.mjs) 在每次 `npm run check:ui` 中自动强制校验以下红线：

1. **三端令牌对账**：`MOTION.md` frontmatter 中所有 `durations / easings / shifts / scales / thresholds / tactile` 数值必须与 `my-tokens.css` 完全一致，且核心时长必须与 `presence.ts` 导出的 `MOTION_*_MS` 毫秒常量完全一致。
2. **唯一声明源**：所有 `--my-motion-*` 与 `--my-ease-*` 令牌仅允许在 `packages/workspace-ui/src/styles/my-tokens.css` 声明。
3. **零悬空关键帧**：全仓 CSS 引用的每个 `animation` / `animation-name` 必须存在对应 `@keyframes` 声明。
4. **ClearType 终态归零**：共享与桌面端 `my-motion.css`、`my-feedback.css` 中所有进场 keyframe（`*-in` / `*-reveal` / `*pop` / `*focus`）若包含 `transform`，终态必须为 `transform: none`。
5. **零抖动按键守卫**：`--my-tactile-press-y` 恒为 `0px`、`--my-tactile-press-scale` 与 `--my-control-press-scale` 与 `--my-icon-hover-scale` 恒为 `1`；标准交互按钮（`.my-control` 等）的 `:active` 规则禁止施加 `transform` 位移或缩放。
6. **无毛玻璃与零滚动条抖动**：吸顶头与全屏遮罩禁止 `backdrop-filter`；`:hover / :focus / :active` 禁止改写 `overflow` / `scrollbar-*`。
