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

## 按需查阅与冲突裁决

- **文案与局部逻辑微调**：直接阅读受影响模块对应的 `.trellis/spec/` 文档。
- **样式、控件与布局调整**：阅读 [DESIGN.md](DESIGN.md) 相关章节、[MOTION.md](MOTION.md) 与 [前端样式规范](.trellis/spec/frontend/css-design.md)。
- **新页面或重设计**：先通读 [PRODUCT.md](PRODUCT.md) 与 [前端视觉与交互设计规范](.trellis/spec/frontend/design-principles.md)，再对照 [DESIGN.md](DESIGN.md)、[MOTION.md](MOTION.md) 与 [前端样式规范](.trellis/spec/frontend/css-design.md)。
- **冲突裁决**：`impeccable`、`ui-interaction-craft` 等通用前端技能的默认建议若与 `DESIGN.md`、`MOTION.md` 或 `css-design.md` 冲突（例如 `10px` 圆角、浅色卡片 `1px` 发丝边配合微阴影、按钮零位移沉降按压），一律以 `DESIGN.md`、`MOTION.md` 与 `css-design.md` 为准。

## 核心视觉红线

- 以设置界面为视觉基线，复用共享组件与设计令牌，保持 `bg-shell` → `bg-canvas` → `bg-panel` → `bg-elevated` 四层表面层级与细描边/微阴影。
- 普通条目名称使用 `my-item-title`，必要描述使用 `my-item-description`；普通居中页面内容区上限 `1120px`，表格、看板与分栏工作区可铺满。
- 中性色为主，点睛色不超过界面有效面积的 5%；语义状态提供颜色之外的文字或图形反馈。
- 发送、停止等图标式快捷操作默认无外框与实心底框，保留共享悬停、按下与键盘焦点反馈；含义不明确的操作显示简短名称。选择器主标签仅显示目标项名称，需区分同名项时在次级位置显示来源。
- 圆角统一使用 `--my-radius-base: 10px`，主对话编写器外层使用 `--my-radius-composer: 16px`，三档密度共用同一圆角令牌；圆形/轨道用 `full` 或 `round`，拼接内侧与全屏贴边用 `0`。页面禁止自行声明局部圆角。

## 交互与动效原则

- 系统能可靠判断的直接给结果，能安全代办的直接执行并反馈；仅缺少必要业务信息或需授权/决策时就地提问。
- 权限、数据丢失风险与不可逆影响在用户决定前明确呈现；破坏性操作远离常用入口，需授权的操作获准后执行。
- 同一项操作保持一致名称、入口与反馈，删去口号与冗余说明；操作立即回应并保持焦点或按组件规则恢复焦点，可逆操作提供撤销。
- 动效克制、清晰可感知且可中断，严格遵守 [MOTION.md](MOTION.md) 共享令牌与零抖动按键红线（普通按钮 `:active` 严禁位移或缩放，改用瞬时底色沉降与阴影收平）；减弱动态效果模式下保持功能与状态反馈完整可用。

## 前端验收（按改动风险分级）

- **文案与局部样式微调**：运行 `npm run typecheck` 与 `npm run check:ui`，核对受影响视图渲染正常，不必做全矩阵回归。
- **布局、共享组件与核心交互改动**：在实际界面检查三套正式主题（`light / dark / midnight`）、三档界面密度（Small / Standard / Large）、键盘焦点、悬停与减弱动态效果；桌面端覆盖窄窗口与宽屏，仅涉及团队 Web 时覆盖手机断点。
- **长列表或连续动效改动**：补充实测受影响场景帧时间，检查抖动、闪烁、意外重排与溢出。当前环境无法启动真实应用窗口时，必须如实标明静态检查范围与未实机验收项。

## 全项目体验或动效专项整改流程

仅在用户显式发起“全项目体验/动效专项整改”时触发；普通局部 UI 或动效调整按常规开发与分级验收执行。

1. 自行走查全项目并直接修复确认的问题；如需引入异构外部模型担任顾问，按 `agent-cast` 规则先征得用户同意或由用户点名后再调用（避开当前主助手自身）。
2. 打开实际应用，按前端验收要求走完受影响流程，覆盖常用操作、撤销、中途再操作与异常反馈。
3. 经用户同意调用独立异构模型审查改动和验收结果；修复确认的问题并复验。
4. 通过适用的生产检查后，默认停在本地检查通过与提交/合并清单待确认；仅当用户在本次任务中已明确授权发布分支与合并上线时，才执行合并发布并确认结果。
