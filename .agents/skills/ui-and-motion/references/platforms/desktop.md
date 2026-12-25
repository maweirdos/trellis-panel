# 桌面端

## 宿主与组件

| 渲染方式 | 使用机制 | 重点边界 |
| --- | --- | --- |
| **Electron（Crux 主战场）/ Tauri DOM 界面** | `workspace-ui` 共享组件、CSS 令牌、`.my-root` Portal、浏览器焦点与 `useEscLayer` | 同时检查无边框窗口、ClearType 渲染、WebView 裁切与系统原生界面（窗口/托盘/通知） |
| Windows 原生 | WinUI 等系统组件 | 对话框窗口归属、系统按钮角色与系统输入 |
| macOS 原生 | AppKit / SwiftUI 现有组件 | 窗口关联呈现、取消语义与平台默认按钮 |
| 桌面跨端原生渲染（Flutter / RN） | 框架自身布局、焦点与动画机制 | 桌面输入与宿主边界，不按框架名套用移动端规则 |

桌面任务优先保障鼠标键盘、多栏并行、多窗口与长文本阅读。窄桌面窗口可重排布局（如 `@container` 或释出锁定滚动），但不移除键盘路径或改成手机返回逻辑。

## 窗口、浮层与焦点

- 对话框、菜单、Tooltip 与抽屉统一 Portal 到所属窗口的 `.my-root`（禁止挂载到无主题 `body` 或嵌套 `.my-root`），继承当前主题（`light/dark/midnight`）与密度（`small/standard/large`），模态固定遮罩覆盖整个标题栏并声明 `no-drag`。
- 全视口遮罩与 `sticky` 表头严禁 `backdrop-filter`；所有浮层进场动画终态归零至 `transform: none` 并用 `backwards`，保障 Windows ClearType 中文锐利渲染。
- `Escape` 由中央 `useEscLayer` 栈按层级单次消费（菜单/气泡 → 抽屉/弹窗 → 页面），严禁组件各自挂独立全局 `Escape` 监听导致一键全关。
- 多窗口后台更新不抢夺当前活动窗口焦点；模态关闭后立即释放 `Escape` 与背景 `inert`，并在提交后的微任务归还焦点（原触发点失效则交由流程下一有效目标）。
- 同一窗口的模态确认通过 `DialogHost` 串行呈现，不从多异步入口叠弹；原生系统对话框遵循宿主按钮角色与排列，不把网页顺序强套系统框。

## 鼠标、键盘与零抖动交互

- 按钮、图标、导航与卡片严格执行**零抖动按压**：按下 `45ms` 底色沉降 + `--my-shadow-pressed` 阴影收平，松手 `160ms` 回弹；**严禁 `:hover/:active` 施加 `translateY`/`scale`**，也严禁在交互伪类改写 `overflow`/`scrollbar-*`。
- 按钮与图标具备明确名称、悬停、按下、禁用与 `:focus-visible`（三层中性聚焦环）；必要操作不依赖悬停才能发现。
- 快捷键按当前焦点作用域生效，编辑区内的复制、撤销、选区与方向键不被全局导航抢走；中文 IME 组字期间 `Enter` 绝不误触发提交。
- 触屏电脑仍可点选操作；不因检测到鼠标能力就彻底藏死触控可达性。

## 分栏、标题栏与无边框窗口动效

- 左右可折起分栏使用常驻 CSS Grid 轨道过渡（`0px ↔ 目标宽`，`220ms out`）+ `usePresence` 保活；分栏宽度拖动通过 `usePointerResize` 实时关闭过渡直接跟手，捕获指针并处理移出、失焦、`Escape` 与卸载还原基准值，双击分隔线恢复当前密度默认宽度。
- 标题栏交互区声明 `app-region: no-drag`，避免按钮落入窗口拖动区；主标题栏与内容分栏拖动边界清晰分离。
- 无边框窗口最大化平滑贴边去留白，失焦时顶栏与模块栏柔和退让（`opacity: 0.72`），点击最小化/关闭前做 `130ms` 淡出；**严禁在 `Alt+Tab` 切回或最小化/最大化切换时对整窗施加 `scale` 回弹**。
- 分栏与内容区各自拥有明确的 `.my-scrollbar` 滚动归属，不出现跨面板横向滚动；桌面锁定工作区在视口高 `≤ 620px` 时自动释放为 `PageBody` 滚动。

## 检查

- 窗口缩放、最大化、多 DPI 与跨显示器移动后，浮层锚点、边界阴影与命中区准确。
- 流式追加、等宽数字（`tabular-nums`）、跟底胶囊与动态计数不改变外层工作区几何。
- 鼠标滚轮、触控板惯性、全键盘盲操、ClearType 中文锐度与 `prefers-reduced-motion: reduce` 均成立。

## API 参考

- [Electron Custom Window Interactions](https://www.electronjs.org/docs/latest/tutorial/custom-window-interactions)
- [Windows Dialog Controls](https://learn.microsoft.com/en-us/windows/apps/develop/ui/controls/dialogs-and-flyouts/dialogs)
- [Apple Alerts](https://developer.apple.com/design/human-interface-guidelines/alerts)
