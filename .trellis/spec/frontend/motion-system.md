# 前端动效与防抖系统规范

全系统（桌面端、团队 Web 与共享 `workspace-ui`）**强制**遵守根级 [MOTION.md](../../../MOTION.md) 动效契约、共享动效令牌、共享原语与零抖动红线。所有新交互与重构必须复用共享底座，严禁另起局部手写动画体系或引入第三方动画库。

## 0. 强制执行红线（开发与审查阻断项）

1. **禁止手写私有参数与绕过退场**：时长与缓动必须来自 `my-tokens.css` / `presence.ts`；弹窗、菜单、气泡、抽屉、浮动胶囊、筛选芯片必须经 `usePresence` / `Modal` / `Dropdown` / `Tooltip` 实现双态进退场，**严禁**外层直接 `if (!open) return null` 绕过退场，**严禁**裸用 `animate-fade-in` 只进不退。
2. **禁止裸切展开与加载闪现**：常规文档流折叠必须用 `<DisclosureGrid mode="flow">`，`LegendList` 虚拟列表顶层行必须用 `<DisclosureGrid mode="reveal">`，长内容展开必须用 `<ContentClamp>`（严禁硬切 `max-height: none`），懒加载/异步就绪交接必须用 `<LazyStage>` + `<PageLoading>`（快于 `140ms` 不显转圈/流光条）。
3. **强制复用 AI 工作台与高频微交互原语**：命中 `MOTION.md` §5 场景（思考扫光、工具轨迹、滚动数字、非虚拟列表 FLIP、复制图标切换、同步骨架屏、上下文树图、长按确认、菜单光枕、连接心跳、空状态）时，必须优先复用已有原语（`ShimmerText`、`NumberTicker`、`useSmoothValue`、`useFlipList`、`useGlideHighlight`、`CopyMorphIcon`、`SkeletonGroup`、`ContextMapBar`、`HoldToConfirmButton`、`KnockIndicator`、`EmptyState`）。
4. **触感零抖动与 ClearType 安全**：按钮/图标/导航/卡片 `:hover` / `:active` 严禁 `translateY` / `scale`；进场 `@keyframes` 终态必须 `transform: none` 且禁止 `forwards`；全屏遮罩与吸顶头严禁 `backdrop-filter`；交互伪类严禁改 `overflow` / `scrollbar-*`。

## 1. 架构分层与单源契约

- **权威契约文档**：根级 [MOTION.md](../../../MOTION.md)（YAML frontmatter 由 `npm run check:ui` 与 CSS/TS 源自动 1:1 对账）。
- **令牌唯一定义源**：`packages/workspace-ui/src/styles/my-tokens.css`（`check:ui` 强制 `--my-motion-*` / `--my-ease-*` 仅在此处声明）。
- **共享动效样式层**：`packages/workspace-ui/src/styles/my-motion.css`，由 `packages/workspace-ui/src/workspace.css` 引入，桌面端与团队 Web 共同消费。
- **桌面端扩展动效层**：`src/renderer/src/my/my-motion.css`，由 `src/renderer/src/my/my.css` 引入，仅承载桌面端专属的路由 True Crossfade、窗口最小化/最大化/失焦、任务右侧抽屉与命令面板动效。
- **品牌几何动效层**：`src/renderer/src/my/BrandMotion.tsx` + `src/renderer/src/my/brand-motion.css` + `resources/brand/geometry.json`（36 颗持久像素块在 `observe / c / loading / waiting` 四态间无缝变形）。
- **共享 React 原语与时长常量**：
  - `packages/workspace-ui/src/controls/presence.ts`：`usePresence`、`prefersReducedMotion`、`MOTION_PRESS_MS`（`45`）、`MOTION_MICRO_MS`（`105`）、`MOTION_EXIT_MS`（`130`）、`MOTION_POP_EXIT_MS`（`125`）、`MOTION_TOOLTIP_EXIT_MS`（`105`）、`MOTION_FAST_MS`（`160`）、`MOTION_PAGE_MS`（`185`）、`MOTION_REVEAL_MS`（`210`）、`MOTION_NORMAL_MS`（`220`）、`MOTION_DISCLOSURE_MS`（`230`）、`MOTION_CLAMP_MS`（`280`）、`MOTION_SLOW_MS`（`320`）、`MOTION_LOADING_DELAY_MS`（`140`）、`MOTION_HOLD_CONFIRM_MS`（`420`）。
  - `packages/workspace-ui/src/controls/motion-primitives.tsx`：`ShimmerText`、`NumberTicker`、`useSmoothValue`、`useFlipList`、`useGlideHighlight`、`CopyMorphIcon`、`SkeletonGroup`、`SkeletonBlock`、`ContextMapBar`（零新增依赖，严格遵守 `MOTION.md` §5 AI 工作台与高频微交互动效契约）。
  - `packages/workspace-ui/src/controls/ui.tsx`：`LazyStage`、`PageLoading`、`DisclosureGrid`、`ContentClamp`、`Modal`、`Dropdown`、`Tooltip`、`HoldToConfirmButton`（内底蓄能 + 外圈描边）、`KnockIndicator`（连接心跳信号）、`EmptyState`（交互式极简矢量空状态）、`useRetainedValue` 及全部 `motion-primitives` 重导出（桌面端经 `src/renderer/src/my/ui.tsx` 重导出）。

## 2. 六档场景与缓动矩阵

| 场景类别 | 令牌与参数 | 运动方式 | 共享原语 / 类名 | 适用场景 |
| --- | --- | --- | --- | --- |
| **零抖动按键按压（Tactile Press）** | `--my-motion-press` (`45ms`) 按下 / `--my-motion-fast` (`160ms`) + `--my-ease-out` 松手 | **零位移、零缩放**（`--my-tactile-press-y: 0px`、`--my-tactile-press-scale: 1`），仅做底色沉降与 `--my-shadow-pressed` 阴影收平 | `.my-control`、`.my-icon-control`、`.my-composer-control`、`.my-module-button`、`.my-segment`、`.my-tab` | 全部常规按钮、图标按钮、导航项与可点击卡片 |
| **微反馈与状态控件（Micro）** | `--my-motion-fast` (`160ms`) + `--my-ease-out` / 滑块拉伸 `--my-dur-micro` (`105ms`) + `--my-ease-snappy` | 悬停底色/边框、Switch 液态微拉伸、Checkbox 描边、Segmented/Tabs 弹簧底托（`220ms spring`） | `.my-switch`、`.my-checkbox`、`.my-segmented-indicator`、`.my-tabs-indicator` | 开关、勾选、分段切换、页签、折叠箭头 |
| **文档流折叠（Disclosure · flow）** | `--my-motion-disclosure` (`230ms`) + `--my-ease-standard` (`0.2, 0, 0, 1`) | CSS Grid `0fr ↔ 1fr` + `opacity` + 内部 `4px → none` 轻滑，展开定稿后切 `overflow: visible` | `<DisclosureGrid mode="flow">`（默认） | 侧栏分组、卡片内抽屉、表单高级选项、工具输出详情 |
| **虚拟列表入场（Disclosure · reveal）** | `--my-motion-reveal` (`210ms`) + `--my-ease-standard` | 单帧定稿布局高度 + 纯合成层 `my-reveal-in`（`opacity 0→1` + `-7px → none`，无 `forwards`） | `<DisclosureGrid mode="reveal">` | 直接挂载在 `LegendList` 等绝对定位虚拟列表上的顶层折叠行 |
| **长内容解裁切（ContentClamp）** | `--my-motion-clamp` (`280ms`) + `--my-ease-standard` | `max-height` 由预览高平滑展至真实高，底部柔光淡出、按钮栏 `1fr → 0fr` 收拢 | `<ContentClamp>` | 长文档/技能正文、日志输出、长说明、预览摘要 |
| **浮层 / 弹窗 / 抽屉 / 切页 / 懒加载** | 下拉/气泡 `160ms spring`（`7px / 0.965`）；弹窗/抽屉 `220ms spring`（`12px / 24px`）；退场 `130ms exit`；一级热切 `185ms` True Crossfade；懒加载就绪加载层 `130ms exit` + 一级页 `220ms` 零位移溶解 / 二级子视图 `210ms` `7px → none` 定焦 | `usePresence` 双态托管，退场快于进场；`<LazyStage>` 统一承接 Suspense 挂起与异步加载完后的平滑交接 | `Modal`、`Dropdown`、`Tooltip`、`usePresence`、`LazyStage`、`.my-task-surface`、`.my-route-stage` | 弹窗、菜单、气泡、右侧详情抽屉、模块/路由切换与懒加载页签 |

## 3. 六条工程防抖与渲染安全红线

1. **零抖动按压与触发器零位移**：普通按钮、图标按钮与可点击卡片在 `:hover/:active` 中严禁施加 `translateY` 或 `scale`（防止 Windows ClearType 重采样发虚与快点颤动）；折叠头与激活项严禁突变 `padding`、`border-width`、`font-weight`、`width`（`fit-content ↔ 100%`）或 `container-type`。
2. **文档流与虚拟列表分治**：普通文档流内部使用 `<DisclosureGrid mode="flow">`（超过 40 行自动直切）；直接作为 `LegendList`（`position: absolute; top`）顶层行渲染的折叠块必须使用 `<DisclosureGrid mode="reveal">`。
3. **禁止挤压省略号文本**：禁止在带 `text-overflow: ellipsis` 的单行标题旁做 `0fr ↔ 1fr` 宽度挤压动画；辅助图标/操作组改用纯透明度 `my-fade-enter` 或零挤压浮层 `.my-hover-actions`。
4. **退场保留渲染态**：折叠或关闭动画期间，使用 `useRetainedValue` 保留富排版状态（Markdown 排版、语法高亮、预览数据）直至卸载完成。
5. **Windows ClearType 与 `position: sticky` 安全**：所有进场 `@keyframes` 终态必须收口至 `transform: none`，并使用 `animation-fill-mode: backwards` 或省略 fill-mode；退场动画保留 `both` 以防卸载前闪烁；嵌套吸顶头通过 `Math.floor` 计算 `--*-sticky-top` 并以 `border-radius: 0` 贴边拼接。
6. **无障碍与可中断**：所有过渡可随时中途反向打断，不以动画结束回调推进业务状态；`prefers-reduced-motion: reduce` 下统一降级为即时直切。

## 4. 自动化守卫与验收要求

- 阶段切换与持续扫光同时出现时，外层 `<span key={label} className="my-phase-swap">` 负责阶段切换，内层 `<ShimmerText active={working}>` 负责持续扫光。两个类都设置 CSS `animation`，放在同一节点会相互覆盖。验收时在切换结束后通过 `getAnimations()` 确认运行态仍有 `my-shimmer-text-sweep`，待回答和减弱动态模式下应为静态可读文本。

- `npm run check:ui`（`scripts/check-design-system.mjs`）静态强制检查：
  - `MOTION.md` frontmatter 令牌与 `my-tokens.css`、`presence.ts` 三端 1:1 对账；
  - `--my-motion-*` / `--my-ease-*` 仅在 `my-tokens.css` 声明；
  - 全仓所有 CSS `animation` / `animation-name` 引用的 keyframe 均已声明（杜绝悬空动画）；
  - 共享与桌面端 `my-motion.css`、`my-feedback.css` 进场 keyframe 终态必须为 `transform: none`；
  - 零抖动按键守卫（`--my-tactile-press-y: 0px`、`--my-tactile-press-scale: 1`、标准按钮 `:active` 禁止 `transform`）；
  - 交互伪类禁止改写 `overflow` / `scrollbar-*`，吸顶头与全屏遮罩禁止 `backdrop-filter`。
- 验收涉及按钮按压、连续展开/收起、列表折叠或浮层切换的改动时，需核对点击触发点 0px 跳动、文字无重采样轻颤、收起无内容闪切、快速连点中途打断正常，以及减弱动态效果模式可用。
