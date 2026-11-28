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

## 文字输出
与用户交流使用大白话并结合场景来解释说明

# 本地验证规范 (Local verification)

- 保持项目自有的测试代码、测试固件（fixtures）、模拟数据（mocks）、快照及验证报告仅在本地保留，不得暂存（stage）、提交（commit）或强制添加至代码库。
- 将临时验证脚本及产物统一放置在操作系统 TEMP 临时目录下，严禁引入被跟踪的测试运行器、CI 测试作业或仅供测试的依赖项。
- 完整保留生产检查与生命周期保护规则：`check:acpx`、`check:ui`、`typecheck`、`build`、`postinstall` 以及现有的开发/构建/类型检查/打包保护，执行适用的生产检查并汇报结果。
- 禁止修改全局 Git 配置或 Git hooks 来强制推行这些规则。
- 涉及注册表写入或卸载清理的真实安装验收必须在隔离 Windows 用户或虚拟机中执行；TEMP 安装目录不隔离 HKCU。不得对日常 Windows 用户的注册表执行测试清理或递归删除。
- PowerShell 验证脚本不得将 `$Matches`、`$PID`、`$HOME` 等自动变量用作业务变量；正则匹配会覆盖大小写不敏感的 `$Matches`。删除或移动前必须校验非空的规范绝对路径和目标归属，任何校验错误立即终止脚本，不得继续清理。

# UI/UX 设计标准与执行红线 (UI design standard)

- 开始设计或修改前端前，完整阅读 [PRODUCT.md](PRODUCT.md)，再阅读 [DESIGN.md](DESIGN.md) 和 [前端样式规范](.trellis/spec/frontend/css-design.md)。以设置界面为视觉基线，遵守设计系统的组件规则，复用共享组件与设计令牌。
- 保持 `bg-shell` → `bg-canvas` → `bg-panel` → `bg-elevated` 的表面层级。按表面角色使用细描边和微阴影。静态设置面板使用表面色、分组底色和一像素边界。
- 用共享令牌区分主要、次要和辅助文字，确保可读性。核心指标使用展示级字号和字重，线性图标与文字光学垂直对齐。普通条目名称使用 `my-item-title`，有必要呈现的描述使用 `my-item-description`。页面标题、阅读正文、数值、状态及可编辑内容各用对应的排印角色。
- 普通居中页面的内容区上限为 1120px，表格、看板和分栏工作区可铺满。模块之间留白，同组内容紧凑，导航保持浅层。进度、状态标签和用户卡片用于呈现真实且当前有用的信息。
- 以中性色为主，点睛色不超过界面有效面积的 5%。信息、成功、警告和危险使用各自的语义颜色，并提供可识别的文字或图形反馈。
- 发送、停止等图标式快捷操作默认无外框和实心底框，保留共享的悬停、按下和键盘焦点反馈。含义不明确的操作显示简短名称。输入字段、选择器和其他按钮采用各自的共享样式。选择器主标签只显示目标项名称，确需区分同名项时，在次级位置显示来源。
- 普通矩形表面与控件使用 `--my-radius-base: 10px`，主对话编写器的外层容器使用 `--my-radius-composer: 16px`。三档密度沿用同一圆角令牌。功能圆形和轨道使用 `full` 或 `round`，拼接内侧和全屏贴边使用 0。嵌套圆角由设计系统统一定义，页面禁止声明局部圆角或按间距自行计算。
- 交互改动优先保障用户顺利完成任务，并兼顾代码维护和智能体协作。遵守无障碍和类型安全要求，修复目标范围内的问题并保持其他操作的兼容性。

## 用户体验

- 系统能可靠判断的直接给出结果，能安全代办的直接执行并反馈。缺少系统无法取得的必要信息，或需要用户授权、决策时，就地提问。
- 直接呈现当前任务所需的内容和常用操作，低频但仍有用的操作与诊断信息按需展开，并保留可发现、可用键盘和触屏操作的入口。
- 同一项操作在各处使用一致的名称、入口、用法与反馈。优先用布局和控件表达意图，保留操作名称、必要的字段说明、状态及恢复提示。删去口号、重复说明和冗余徽标。界面难懂时先梳理布局和操作路径。
- 权限、数据丢失风险和不可逆影响在用户决定前明确呈现。破坏性操作远离常用入口，按风险设置防误触保护，需要授权的操作在获准后执行。
- 操作立即回应，就地反馈真实进度和结果，保留输入和操作位置。普通反馈保持当前焦点，需要管理焦点的弹层按组件规则恢复焦点。开关和折叠内容可用同一控件恢复原状，其他可逆操作提供撤销。

## 动效

- 按状态变化走查，从页面切换到单个图标、数值或勾选标记，覆盖出现、消失、移动、尺寸变化、内容和图标切换、数值变化、按下、悬停、加载、完成和出错。
- 以 Apple 系统动效为参考，用短而轻的过渡交代元素从哪来、到哪去、与哪个对象或操作相关。高频操作快速回应，无须解释的变化直接完成，操作可用性以真实业务状态为准。
- 同类变化复用共享的曲线、时长和节奏。拖动和调整大小直接跟手。动画期间再次操作时，从当前状态接续或反向过渡。
- 只让必要的元素参与动画。涉及动效改动时，实测受影响场景的帧时间，覆盖其中的长列表和长内容，对照目标设备刷新率确认动效稳定满帧，并检查抖动、闪烁、意外重排和溢出。减少动态效果模式使用设计系统的过渡规则，内容与操作保持完整可用，状态反馈清晰。

## 前端验收

- 在实际界面验收受影响的流程，检查浅色、深色和三档界面密度（Small / Standard / Large）下的渲染、键盘焦点、悬停和减少动态效果。按界面支持范围覆盖手机、窄窗口和宽屏。

## 全项目体验或动效整改流程

1. 自行走查全项目，同时请 Gemini 全程担任方案、文案与交互顾问。直接修复确认的问题。
2. 亲自打开应用，按前端验收要求走完受影响的流程，覆盖常用操作、撤销、中途再次操作和异常反馈。
3. 请 GPT 独立审查改动和验收结果。修复确认的问题并复验。
4. 通过适用的生产检查后，按本次任务约定的发布范围和项目发布流程直接合并上线，并确认发布结果。
