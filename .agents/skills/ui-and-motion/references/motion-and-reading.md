# 动效、状态变化与阅读实战手册

> 不按部件去列，按「状态变化」去找。界面上任何东西的状态一变，都问一句：这个变化用户看得懂吗？是突然跳过去的，还是有来有去、交代清楚了？

本文件与根级 [MOTION.md](../../../../MOTION.md) 及 [motion-system.md](../../../../.trellis/spec/frontend/motion-system.md) 完全对齐。动效同时承担**取代冗余说明文字**的核心职责：凡能靠空间位移、焦点引导、蓄能推进、形态交接或微闪确认说清楚的状态变化，一律不用文字解释。

## 一、好动效的七条标准

1. **解释发生了什么，而不是装饰**：交代元素从哪来、到哪去、和什么有关；剔除任何不服务于空间引导或状态流转的装饰反馈。
2. **整个项目一套语言**：同类变化使用同一条曲线、同一套时长阶梯与同一个共享原语，严禁各页面私自发明时长、缓动或引入第三方动画库。
3. **克制且有目的**：快、轻、不抢戏；用户高频重复操作更快（按压 `45ms`、微反馈 `105ms`、退场 `130ms`），宁可少动也不乱动。
4. **跟手且随时可打断**：拖动与调宽零缓动滞后、直接跟手；动画播放中再次触发、反向切换或关闭，立即从当前进度自然接续，绝不阻断下一次操作。
5. **不付性能代价**：只动必要区域与合成属性，长列表与高频流式场景稳定满帧，按实际帧时间实测后再交付。
6. **不引入新问题**：0 抖动、0 闪烁、0 重排、0 溢出、0 ClearType 中文字发虚；尊重 `prefers-reduced-motion: reduce` 即时直切且功能完整。
7. **多场景全成立**：宽屏、窄窗口、手机（适用时）、`light / dark / midnight` 三套主题与 `small / standard / large` 三档密度全部成立。

## 二、按「状态变化」找动效（12 类状态全映射）

先看静止的前后两帧，再按状态变化逐项核对因果、Crux 标准配对与降级行为：

| 状态变化 | 必须交代的因果 | Crux 标准原语 / 令牌配对 | 中断或减弱动态效果时 |
| --- | --- | --- | --- |
| **1. 出现 / 消失（浮层、抽屉、气泡、芯片）** | 从触发锚点来，关闭干脆回撤，不绕过退场 | `usePresence`、`Modal`（`220ms spring` 进 / `130ms exit` 退）、`Dropdown`/`Tooltip`（`160ms spring` 进 / `130ms exit` 退）、`.my-task-surface`（`24px` 滑入）、`.my-filter-chip`；**严禁外层 `if (!open) return null`** | 关闭瞬间释放 Escape 与焦点拦截，重开原地接续；减弱时直切并保持选中与焦点 |
| **2. 页面切换 / 子视图切换** | 保留视觉锚点，零闪白、零整页漂移 | 一级模块热切：`185ms` 零位移 True Crossfade（`.my-route-stage`）；同域子视图：`160ms` 纯淡入（`.my-subview-stage`）；冷加载经 `<LazyStage>` + `<PageLoading>` | 快速连切模块以最新路由为准；减弱时退化为即时直切 |
| **3. 移动 / 列表重排 / 栏位推拉** | 周边元素平滑让位，不瞬间瞬移丢对象 | 非虚拟列表重排：`useFlipList`（`220ms spring` WAAPI）；左右侧栏推拉：CSS Grid `grid-template-columns: 0px ↔ target`（`220ms out`）+ `usePresence` 保活；Tab/分段底托：`.my-tabs-indicator`/`.my-segmented-indicator`（`220ms spring`） | 拖宽期间关闭过渡保持跟手；**严禁对 `LegendList` 顶层行用 `useFlipList`**；减弱时直切 |
| **4. 变大小 / 折叠展开 / 长内容解裁切** | 展开方向与范围清晰，兄弟节点同步让位，不跳动 | 文档流折叠：`<DisclosureGrid mode="flow">`（`0fr ↔ 1fr` `230ms standard`，超 40 行自动直切）+ `<ChevronRight>` `90deg`；虚拟列表顶层行：`<DisclosureGrid mode="reveal">`（单帧定高 + `210ms` 纯合成层淡滑）；长内容解裁切：`<ContentClamp>`（`280ms standard`） | 快速连点展开/收起立即反向接续；收起期用 `useRetainedValue` 保留富排版防闪空；**严禁硬切 `max-height: none`** |
| **5. 换内容 / 阶段切换 / 悬浮预览** | 新旧阶段无缝衔接，不产生布局跳动 | AI 阶段文案：`my-phase-swap`（`185ms spring`，`4px → none`）；命令面板预览卡：`70ms` 防抖 + `130ms backwards` 定焦淡入（终态 `transform: none; filter: none`） | 连续快切以最新项为准；减弱时直出新内容 |
| **6. 换图标 / 微形态切换** | 原位交接，外框纹丝不动 | 剪贴板↔对勾：`<CopyMorphIcon>`（`160ms out / 210ms spring`）；编写器发↔停：`.my-composer-action-morph`（`210ms spring`）；星标收藏用 `FavoriteStar`，确认图标用 `.my-star-pop`；勾选绘制：`my-check-draw` | 外框严禁 `:active scale()`；减弱时直接切换最终图标 |
| **7. 数值跳动 / 连续指标变化** | 保留对象与单位槽位，看清涨跌方向 | 里程表滚动数字：`<NumberTicker>`（`320ms spring` + `tabular-nums`，超 12 位哈希禁用）；连续进度/条形：`useSmoothValue` 临界阻尼插值；上下文占比：`<ContextMapBar>`（`320ms spring` + 悬停余段降噪至 `0.38`） | 高频更新继承速度直达最新值，不排队慢滚；减弱时直出文本 |
| **8. 悬停 / 聚焦 / 菜单跟焦** | 指向明确且 0 布局位移 | 悬停底色/边框 `160ms out`；菜单/命令面板光枕跟随：`useGlideHighlight` + `.my-glide-pill`（`160ms spring` 跟随悬停与 `↑/↓`，离开 `130ms out` 柔隐）；卡片快捷操作 `.my-hover-actions` 绝对定位显隐 | 严禁 `:hover` 改 `overflow`/`scrollbar-*` 或缩放图标（`--my-icon-hover-scale: 1`） |
| **9. 按下（Tactile Press）** | 立即回应触发已收到，文字与边缘 0 抖动 | **零抖动按压**：按下 `45ms`（`--my-motion-press`）瞬时底色沉降 + `--my-shadow-pressed` 阴影收平，松手 `160ms out` 回弹；`Switch` 滑块按住 `105ms snappy` `+3px` 液态拉伸；高危动作 `<HoldToConfirmButton>` `420ms` 描边+底色蓄能（松手 `160ms snappy` 回撤） | **严禁普通按钮/图标/导航/卡片 `:active` 使用 `translateY` 或 `scale`**；减弱时 `HoldToConfirmButton` 仍保留 `420ms` 计时安全阀 |
| **10. 加载 / 等待 / AI 思考** | 告知仍在真实运行，短加载零闪圈，绝不造假进度 | 低于 `140ms`（`--my-motion-loading-delay`）不显转圈或流光条；冷加载用 `<LazyStage>` + `<PageLoading>` / 顶边 `2px` 流光条；局部用 `<SkeletonGroup>` 全局同步扫光（`1550ms`）；AI 思考用 `AgentActivityMark`（`BrandMotion` 36 像素四态）+ `<ShimmerText>`（`1900ms` 柔光扫过，等待人工决策时停扫）；连接状态用 `KnockIndicator` | 离屏/隐藏页面自动暂停循环；完成/取消立即退出等待态，不播完一轮再停 |
| **11. 完成 / 采纳变更** | 原位确认结果生效，随后安静归位 | 工具完成：`my-check-draw`（`160ms`）+ `.my-work-done-flash`（`420ms` 淡绿微闪）；Diff 采纳：删除行 `.my-diff-line-collapse`（`230ms` `1fr → 0fr`）+ 保留行 `.my-diff-accept-flash`（`420ms`）；Toast 退场：卡片右滑 + 外层 `.my-toast-slot` `1fr → 0fr`（`185ms`）自然收拢 | 持久业务状态（已收藏/已保存）不能随短对勾一起消失 |
| **12. 出错 / 校验拦截 / 拖拽** | 就地指向卡点或直接跟手，取消恢复原值 | 快捷键提交拦截：`aria-invalid` + `my-shake-anim` 轻抖并聚焦首个缺失字段；拖宽/滑块：`usePointerResize` / 桌面 `EffortSlider`（按目标和档位集合设 `tuningKey`） 拖动中关闭过渡直接跟手，松手吸附，Escape/失焦/卸载恢复原值 | 严禁把取消/返回/外点当确认提交；减弱时省去晃动与吸附过渡，保留聚焦与错误态 |

## 三、Crux 唯一动效令牌字典（与 `MOTION.md` 1:1 对账）

所有 CSS 令牌唯一声明于 `packages/workspace-ui/src/styles/my-tokens.css`，TypeScript 常量唯一导出于 `packages/workspace-ui/src/controls/presence.ts`（`npm run check:ui` 强制对账）：

### 3.1 时长阶梯

| CSS Token | 值 | TS 常量 | 用途 |
| --- | --- | --- | --- |
| `--my-motion-press` | `45ms` | `MOTION_PRESS_MS` | 按钮/图标/卡片 `:active` 瞬时底色沉降与阴影收平 |
| `--my-dur-micro` | `105ms` | `MOTION_MICRO_MS` | Switch 滑块按压拉伸、微状态响应 |
| `--my-motion-exit` | `130ms` | `MOTION_EXIT_MS` | Modal、Drawer、Dropdown、Tooltip、命令面板、窗口退场 |
| `--my-motion-fast` | `160ms` | `MOTION_FAST_MS` | 悬停底色/边框、Dropdown/Popover/Tooltip 进场、同域子视图淡入、松手回弹、光枕跟随 |
| `--my-motion-page` | `185ms` | `MOTION_PAGE_MS` | 一级模块零位移 True Crossfade、命令面板进场、Toast 槽位折叠、阶段文案切换 |
| `--my-motion-reveal` | `210ms` | `MOTION_REVEAL_MS` | `LegendList` 虚拟列表顶层行 `<DisclosureGrid mode="reveal">` 纯合成层淡滑、发停形变 |
| `--my-motion-normal` | `220ms` | `MOTION_NORMAL_MS` | 居中 Modal 进场、右侧任务抽屉滑入、左右推拉侧栏、Tabs/Segmented 底托、FLIP 让位 |
| `--my-motion-disclosure` | `230ms` | `MOTION_DISCLOSURE_MS` | 文档流 `<DisclosureGrid mode="flow">` `0fr ↔ 1fr` 展开收拢、Diff 删行折叠、附件条 |
| `--my-motion-clamp` | `280ms` | `MOTION_CLAMP_MS` | `<ContentClamp>` 长内容 `max-height` 平滑展高与柔光淡出 |
| `--my-motion-slow` | `320ms` | `MOTION_SLOW_MS` | 品牌 36 像素四态变形基数（`× 1.5 = 480ms`）、`NumberTicker`、计划进度条、`ContextMapBar` |

### 3.2 缓动曲线、位移、缩放与硬锁阈值

- **缓动曲线**：
  - `--my-ease-standard`：`cubic-bezier(0.2, 0, 0, 1)` — 折叠、解裁切、虚拟列表淡滑、流光条（尾段稳落零过冲）
  - `--my-ease-out`：`cubic-bezier(0.22, 1, 0.36, 1)` — 颜色/边框/阴影过渡、切页叠化、侧栏推拉、像素走位
  - `--my-ease-spring`：`cubic-bezier(0.16, 1, 0.3, 1)` — 弹窗、下拉、Tooltip、抽屉、滑动底托、光枕（干脆有张力无回弹）
  - `--my-ease-spring-subtle`：`cubic-bezier(0.34, 1.32, 0.64, 1)` — **仅限**成功图标、星标轻弹；严禁用于按钮、卡片、列表或弹窗
  - `--my-ease-snappy`：`cubic-bezier(0.2, 0.85, 0.25, 1)` — Switch 拉伸、长按确认回撤
  - `--my-ease-exit`：`cubic-bezier(0.4, 0, 1, 1)` — 所有浮层、弹窗、抽屉、遮罩与窗口退场
- **位移与微缩起点（终态必归 `transform: none`）**：`shift-xs: 4px`、`shift-sm: 7px`、`shift-md: 12px`、`shift-drawer: 24px`；`pop-scale: 0.965`、`modal-scale: 0.968`、`tooltip-scale: 0.97`。
- **阈值与零抖动触感锁定**：`--my-motion-loading-delay: 140ms`、`--my-motion-hold-confirm: 420ms`；`--my-tactile-press-y: 0px`、`--my-tactile-press-scale: 1`、`--my-control-press-scale: 1`、`--my-icon-hover-scale: 1`。

- **回执与预演**。完成微闪用 `--my-motion-feedback`，定位用 `--my-motion-attention`。运行轨迹、文字扫光和连接信号分别用 `--my-motion-sweep`、`--my-motion-shimmer`、`--my-motion-signal`。预演用 `--my-motion-preview-short` 或 `--my-motion-preview`，包含落定后的停留。路径可用 `pathLength={100}` 将短光段送到目标一次。将终态画在原始几何上，确保动画结束和减弱动态效果时呈现相同结果。

## 四、共享原语速查（零新增依赖，优先复用）

所有共享原语位于 `packages/workspace-ui/src/controls/motion-primitives.tsx`、`presence.ts` 与 `ui.tsx`（桌面端经 `src/renderer/src/my/ui.tsx` 重导出）：

- **双态与容器**：`usePresence`、`useRetainedValue`、`Modal`、`ModalPresence`、`Dropdown`、`Tooltip`、`LazyStage`、`PageLoading`、`DisclosureGrid`（`mode="flow" | "reveal"`）、`ContentClamp`、`LabeledDisclosure`、`SummaryDisclosure`、`Tabs`、`Segmented`、`EmptyState`。
- **AI 工作台与微交互**：`ShimmerText`、`NumberTicker`、`useSmoothValue`、`useFlipList`、`useGlideHighlight`、`CopyMorphIcon`、`FavoriteStar`、`SkeletonGroup` / `SkeletonBlock`、`ContextMapBar`、`HoldToConfirmButton`、`KnockIndicator`、`SignalMeter`、`SecretPeek`。
- **品牌 36 像素四态几何**：`BrandMotion` / `AgentActivityMark`（唯一几何源 `resources/brand/geometry.json`，36 颗持久像素块在 `observe / c / loading / waiting` 四态间无缝变形，离屏自动暂停，严禁画简化圆圈或旋转图标替代）。
- **高频组合类名（`my-motion.css`）**：`.my-phase-swap`、`.my-work-running-sweep`、`.my-work-done-flash`、`.my-check-draw`、`.my-decision-enter`、`.my-toast-slot`、`.my-notification-progress`、`.my-stream-reveal`、`.my-jump-pill`、`.my-plan-progress-fill`、`.my-plan-connector`、`.my-stagger-item`（`45ms` 步进上限 6 项总延迟 `≤ 270ms`）、`.my-filter-chip`、`.my-glide-pill`、`.my-composer-action-morph`、`.my-attach-tray` / `.my-attach-chip`、`.my-diff-line-collapse` / `.my-diff-accept-flash`、`.my-signal-pulse`、`.my-empty-folder`。

## 五、六条工程防抖与渲染安全铁律

1. **零抖动按压与触发器零位移**：常规按钮/图标/导航/卡片 `:hover`/`:active` 严禁 `translateY`/`scale`；激活/选中/展开态严禁改 `font-weight`、`padding`、`border-width`、`width`（`fit-content ↔ 100%`）或 `container-type`。
2. **文档流与虚拟列表分治**：普通文档流用 `<DisclosureGrid mode="flow">`（超过 40 行自动直切）；`LegendList` 等绝对定位虚拟列表顶层行必须用 `<DisclosureGrid mode="reveal">`，严禁动画顶层行高度。
3. **禁止挤压省略号文本**：带 `text-overflow: ellipsis` 的单行标题旁禁止做 `0fr ↔ 1fr` 宽度挤压动画；辅助动作改用纯透明度或绝对定位浮层 `.my-hover-actions`。
4. **退场保留渲染态**：折叠或关闭动画期间，用 `useRetainedValue` 保持 Markdown、语法高亮或预览数据，避免卸载前一帧闪白或变空。
5. **Windows ClearType 与 `position: sticky` 安全**：所有进场 `@keyframes` 终态必须收口至 `transform: none` 并用 `backwards` 或省略 fill-mode（严禁 `forwards` 锁合成层导致中文发虚或截断内部 `sticky`）；退场动画保留 `both` 防闪烁；全视口遮罩与吸顶头严禁 `backdrop-filter`；交互伪类严禁改 `overflow` / `scrollbar-*`。
6. **无障碍、可中断与窗口克制**：业务状态严禁依赖 `animationend`/`transitionend` 推进；`prefers-reduced-motion: reduce` 下全部过渡与循环收敛为即时直切；无边框桌面窗最大化贴边平滑、失焦顶栏柔和退让（`opacity: 0.72`），**严禁在 `Alt+Tab` 切回或最小化/最大化时对整窗施加 `scale` 缩放**。

## 六、流式文字、阅读滚动与拖拽细则

- **流式正文**：采用块级/词级缓冲柔显（`.my-stream-reveal` `160ms out`，终态无滤镜无位移），正确处理中文、组合字符与 emoji；不拆碎行内选择与复制；严禁为固定打字节奏积压批次或每次 token 变化触发高度跳动；生成末尾可配单字符呼吸光标，完成后立即隐退。
- **阅读与跟底滚动**：位于底部时跟随新内容；用户上翻或主动停止跟随后牢牢锁定阅读位置，不与滚轮/触控惯性抢位置；离开底部时用 `usePresence` 弹出 `.my-jump-pill` 跟底胶囊（远距离点击直跳防漫长滚动）；每个阅读区保持单一滚动容器，返回入口与计数区预留稳定空间不改外层几何。
- **排印与等宽**：动态计时、指标、行号与提交哈希声明 `font-variant-numeric: tabular-nums` 并为最长格式预留槽位；Crux 常规正文与标签锁定 `400` 锐利字重（不机械使用 `450` 避免 Windows DirectWrite 中文发粗）；原生/小程序按各自运行层能力实现等宽与自动布局。
- **拖拽与排序**：鼠标/触控拖动全程关闭缓动、直接跟手，仅松手吸附与邻项让位用短过渡；桌面分栏使用 `usePointerResize` 捕获指针并处理移出、失焦、Escape 与卸载还原；排序提供键盘/按钮等价操作，不劫持系统边缘手势与文本选择。
