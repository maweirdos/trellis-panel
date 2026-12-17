# 反馈、弹层与草稿保护

## 一、选择正确的反馈容器

先判断影响范围、停留时长与是否需要用户决定，再选择对应容器。只有真实模态任务才隔离背景；普通状态与结果绝不因为想突出就弹出阻断式弹窗。严禁在任何通知、结果卡、警告或错误上使用**彩色左边条**，也严禁在弹层和提示里塞入多余的解释性段落。

| 场景 | Crux 桌面端 / 团队 Web 共享原语 | 移动网页 | 原生 App | 小程序 |
| --- | --- | --- | --- | --- |
| 字段校验错误 | 字段旁短错因（`aria-invalid` + `aria-describedby`），提交定位首个错误 | 同左，确保软键盘不遮挡 | 原生字段错误与辅助技术描述 | 表单附近就地错因，按宿主能力关联 |
| 单次操作/请求失败 | `FeedbackNotice`（`compact`/`card`/`inline`）紧邻任务，保留输入与恢复动作，诊断默认折叠 | 任务旁持久警示，恢复动作易触达 | 内容内错误与重试，避免普通失败反复弹系统警告 | 内容内错误与重试，不只给短 Toast |
| 整体离线或降级 | 工作区持续 `PageNotice` / `FeedbackNotice` 横幅，不阻断可用内容 | 页面横幅或稳定状态区 | 页面状态区，保留可读内容 | 页面状态区，恢复不清空草稿 |
| 短成功或可撤销结果 | 触发处 `<CopyMorphIcon>` / `my-check-draw` 或 `Toasts` / `NotificationCard`（可逆破坏用 5–8s Undo Toast） | 轻提示，不遮挡键盘与主操作 | 沿用系统或现有组件 | 宿主 Toast 或已有组件，服从限制 |
| 图标短说明 | `<Tooltip>`（支持 hover + `:focus-visible`，严禁再写原生 `title`） | 可见短标签或可点入口 | 原生帮助方式与明确名称 | 可见短名或直接入口 |
| 少量就近选项 / 选择 | `<Dropdown>` / `<ActionMenu>` / `<Select>`（`.my-menu-*`，**严禁原生 `<select>`**） | 触控 Popover / 底部面板 | 系统菜单或动作面板 | 宿主 ActionSheet 或已有组件 |
| 完整表单或命令面板 | `<Modal>`（黄金样板，核心字段一屏无滚动）或 `CommandPaletteSurface` | 优先独立页面；短任务用适配模态 | 导航页面或系统模态呈现 | 独立页面，不把复杂表单塞进提示框 |
| 高危审批与不可逆确认 | 结构化 Approval Gate 卡、`<HoldToConfirmButton>`（`420ms` 蓄能）或明确范围的 `DialogHost` | 可触达确认，取消不丢草稿 | 系统确认角色与平台默认行为 | 宿主确认能力，校验明确结果字段 |

## 二、就地警示、Toast 与通知栈（Crux 契约）

- **错误靠近对象且可恢复**：失败不抢无关焦点，保留原输入、可用旧结果和直接恢复按钮；原始错误码、堆栈与诊断通过 `FeedbackNotice.diagnostic` 默认折叠、按需展开，且允许选区复制。
- **Toast 节奏与物理退场**：
  - 同一队列最多展示 3 张 `NotificationCard` 并合并完全重复项；info/success 默认 `5s`，warn/error 默认 `9s`（严禁让重要失败按短成功自动消失）。
  - 鼠标悬停、子元素聚焦、内容展开或页面不可见时自动暂停倒计时，底部 `2px` `.my-notification-progress` 倒计时条与暂停态同步，恢复后重给完整阅读时长。
  - 卡片入场 `220ms spring`（终态 `transform: none`），退场时右滑淡出同时外层 `.my-toast-slot` 从 `1fr → 0fr`（`185ms`）平滑收拢，上方通知自然落位不硬掉。
  - 主窗口聚焦时只发一条渲染层 Toast；最小化/失焦/隐藏时只发一条静默系统原生通知，绝不双发、绝不抢窗口焦点。
- **禁止彩色左边条**：所有 `FeedbackNotice`、`NotificationCard`、`ActivityResult` 使用中性四周微描边（不透明实色表面），仅靠语义图标、文字和柔和底面传达严重程度。

## 三、Tooltip、Dropdown、Popover 与菜单

- **统一底座与 Portal**：全部浮层经所属 App 的 `.my-root` Portal 渲染并使用 `position: fixed`（继承当前主题与密度，防被 `overflow: hidden` 或顶栏裁切），空间不足自动翻转并贴视口 `8px` 安全边夹紧；不透明 `bg-elevated` 表面 + `1px` 细边 + `shadow-overlay-200`，严禁 `backdrop-filter`。
- **双态进退场与状态同步**：
  - `Dropdown` / `Select` 进场 `160ms spring`（`7px / 0.965 → transform: none`）、退场 `125ms–130ms exit`；`Tooltip` 悬停首显防抖 `160ms`（`450ms` 内同组相邻控件免等待）、退场 `105ms`；触发按钮统一传 `aria-expanded={open}`，使用 `<Tooltip>` 的元素严禁重复声明原生 `title`。
  - 所有下拉菜单共用 `.my-menu-*`（`30px` 行高、`0 8px` 内边距、垂直选项 `2px` 间隙、右侧唯一对勾、可感知 Oklab 悬停混色），前置图标走 `DropdownItem.icon`、后缀走 `trailing`、选中仅传 `selected`。
- **交互与键盘**：`Tooltip` 只承载纯短说明，有按钮或输入时改用交互式 Popover；触发激活、滚动、resize 或按 `Escape` 时立即隐藏 `Tooltip`；菜单支持方向键、Home/End、首字检索、`Escape` 关闭并归还焦点。

## 四、Modal、草稿保护与禁用自解释

- **挂载权与退场完整（铁律）**：必须将 `open` 透传给 `<Modal open={open}>` 或以 `usePresence` / `ModalPresence` 托管退场，**严禁在外层写 `if (!open) return null` 短路卸载绕过 `130ms` 退场动画**。关闭瞬间立即释放 `useEscLayer` 与背景 `inert` 隔离，焦点在提交后的微任务归还触发点，绝不因退场动画阻塞下一次操作。
- **非破坏性关闭静默留草稿**：表单弹窗点 `取消`、`×` 或按 `Esc` 时自动保留已填草稿，**不弹出**打断式“确定放弃修改吗？”二次确认窗；仅在字段相对初始值真实改动时设 `hasDraft`（删回空值或初值自动清除，不在空白表单常驻「放弃草稿」）。
- **显式放弃走 Undo Toast**：用户主动点「放弃草稿」或执行轻量可逆删除时，直接生效并弹 5–8s 可撤销 Undo Toast（同权限域一键还原），兼顾零打扰与零数据丢失。
- **禁用态与快捷键拦截必须自解释**：提交按钮因缺必填项或校验未过禁用时，气泡直接说清具体卡点（如“请先输入任务标题”）；按下 `Ctrl+Enter` / `⌘Enter` 被拦截时严禁静默吞掉，须标记首个缺失字段 `aria-invalid`、触发 `my-shake-anim` 轻抖并将焦点拉回该字段。
- **高危确认与审批闸门**：
  - 破坏性动作（覆盖/删除文件、外网写入、高危终端命令、生产变更）独立弹出结构化审批卡（Approval Gate）或确认弹窗，决策前清晰列出目标对象、具体参数与不可逆后果；
  - 取消、`Escape`、系统返回或外点关闭只能产生取消语义，绝不超时自动同意、绝不因快速连点重复提交；
  - 同一窗口的模态确认按队列串行呈现，不从多异步入口叠弹重复弹窗；一次 `Escape` 仅关闭最上层有效浮层（菜单/Tooltip → 抽屉/弹窗 → 页面）。

## 参考

- [WAI Modal Dialog](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/)：Web 模态语义与焦点。
- [Apple Alerts](https://developer.apple.com/design/human-interface-guidelines/alerts)、[Action Sheets](https://developer.apple.com/design/human-interface-guidelines/action-sheets)：系统警示与动作选择。
- [Android Dialog](https://developer.android.com/develop/ui/compose/components/dialog)：确认与关闭分别处理。
