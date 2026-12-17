# 网页端

## 输入与布局

- 区分鼠标键盘、触控与混合输入，不只按 User-Agent 或屏幕宽度判断交互方式。
- 使用语义化按钮、链接、输入和表单（团队 Web 复用 `workspace-ui` 共享原语，严禁裸 HTML `<select>`）；动作不伪装成链接，导航保留浏览器打开、复制与历史行为。
- 命中尺寸满足项目规范与 WCAG 2.2 AA 目标大小（一般 `≥ 24 × 24 CSS px`，触控主操作按任务放大命中区）。
- 保留缩放、文字选择、复制与三层中性聚焦环（仅 `:focus-visible` 现轮廓，鼠标点击不现黑框）；不全局禁止文字选中或浏览器手势。
- 桌面端 hover 与 `:focus-visible` 提供同等短说明；触控使用可见短标签或点击入口，不依赖 hover 或长按作为关键操作的唯一入口。

## 弹层、动效与焦点

- 模态打开经 `usePresence` 完整进退场（严禁外层 `if (!open) return null` 短路卸载），焦点进入并锁在内部，背景 `inert` 真实不可操作；关闭瞬间释放隔离并归还焦点。
- 非模态 Popover/Dropdown 经 `.my-root` Portal `position: fixed` 定位，视口边缘自动翻转与夹紧；外点与 `Escape` 行为一致，不无故抢回焦点。
- 锚点滚出可见区、页面滚动或 resize 时及时重定位或关闭 Tooltip；触发激活后 Tooltip 立即隐藏，不遮挡结果。
- 常规按钮/图标/导航/卡片遵循零抖动按压（`45ms` 底色沉降与阴影收平，严禁 `:hover/:active` 位移或缩放）；全视口遮罩与 `sticky` 表头严禁 `backdrop-filter`；原生浏览器 `alert` / `confirm` / `prompt` 不作为业务反馈控件。

## 返回与页面状态

- 浏览器返回使用真实导航历史；只有承担路由语义的编辑任务或覆盖页面才同步 URL/历史，短 Tooltip、菜单与一次性通知不制造垃圾历史条目。
- 防止页面与容器重复消费同一次返回事件；重要草稿持续本地保留，`beforeunload` 仅作辅助，不作移动端防丢失唯一手段。
- 刷新与前进后退按上下文恢复草稿、筛选、阅读位置与真实任务状态。

## 移动浏览器

- 少量选项使用触控 Popover、选择页或底部面板；复杂表单优先独立页面并保留清晰返回语义。
- 不把桌面居中弹窗机械等比缩小；长内容、横屏或舒适大字号下主操作保持可达。
- 软键盘弹起后结合 Visual Viewport 检查真实可视区；固定底栏与安全区、键盘补偿不重复叠加，输入焦点、校验错因与主操作不被遮挡。
- 验证浏览器地址栏伸缩、横竖屏与触控惯性，不手写整页手势动画冒充原生返回。

## 滚动与渲染

- 使用共享 `.my-scrollbar`（`scrollbar-gutter: stable` + 恒定 `6px` 轨道），严禁在 `:hover/:focus/:active` 改写 `overflow` / `scrollbar-*` 引起宽度跳动。
- 文档流折叠用 `<DisclosureGrid mode="flow">`（`0fr ↔ 1fr`，超 40 行自动直切）；虚拟列表顶层行用 `<DisclosureGrid mode="reveal">`；长内容用 `<ContentClamp>`，严禁硬切 `max-height: none`。
- 动态数值统一 `font-variant-numeric: tabular-nums`；常规中文锁 `400` 锐利字重；进场 `@keyframes` 终态必归 `transform: none` 并用 `backwards`；批量合入流式更新，不为每个新字重复启动平滑滚动。

## API 参考

- [WAI Modal Dialog](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/)
- [WCAG Target Size Minimum](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html)
- [Visual Viewport](https://developer.mozilla.org/en-US/docs/Web/API/VisualViewport)
- [beforeunload](https://developer.mozilla.org/en-US/docs/Web/API/Window/beforeunload_event)
