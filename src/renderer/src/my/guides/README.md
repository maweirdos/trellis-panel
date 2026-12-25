# 模块化帮助与指引系统 V3（`src/renderer/src/my/guides/`）

本目录承载 Crux 的**统一帮助与指引系统**：把原本分散在空间侧栏/概览页的实时「起步里程碑」（5 项真实数据自动点亮）与 6 大功能模块的交互式聚光灯引导统一收敛至「帮助与指引」中心，并通过轻量游戏化 XP / 段位体系（总计 `560 XP` = 起步里程碑 `150 XP` + 22 个引导步骤 `410 XP`）与动效微插画提供清晰反馈。

## 目录结构

- `anchors.ts`：语义锚点注册表（`GUIDE_ANCHORS`）与 `guideAnchorProps(id)`。
- `types.ts`：步骤/模块清单、动效场景 ID（`GuideSceneId`）、起步里程碑（`GuideMilestoneStep`）、成长段位（`GuideRankTier`）、XP 汇总（`GuideXpSummary`）与奖励事件（`GuideXpRewardEvent`）类型定义。
- `milestones.ts`：实时数据驱动的 `useGuideMilestones(onAfterAction?)` Hook，复用真实运行环境、Agent、目录/仓库与任务验收状态自动点亮 5 项起步里程碑（总计 `150 XP`）。**仅由懒加载的 `GuideCenterModal.tsx` 直接引入，禁止从 `index.ts` 或 `guide-store.ts` 导出/引用，避免污染渲染层启动闭包。**
- `storage.ts`：`localStorage`（`crux.my.guides.v1`）持久化及 `schemaVersion` 进度对账。
- `router.ts`：`readGuideContext()`（含 `isTeamWorkspace` / `isTeamConnected` 精准区分）与 `navigateToGuideTarget()`。
- `anchor-resolver.ts`：可见性过滤与异步锚点等待（主锚点优先等待至超时后再降级到 `fallbackAnchors`，避免路由首帧误命中常驻侧栏）。
- `shortcuts.ts`：与实际键盘监听保持一致的快捷键速查表。
- `modules/*.ts`：6 份按功能域拆分的精简模块清单（共 22 步、`410 XP`），每份声明 `sceneId` 与步骤 `points`；由 `modules/index.ts` 汇总并导出 `GUIDE_RANK_TIERS`、`computeGuideXpSummary()` 与开发态 `validateGuideRegistry()` 自检。
- `guide-store.ts`：HMR 安全的独立 Zustand 状态库（含 `lastReward` / `clearLastReward` 轻庆祝触发信号；不引入 `.tsx` 或重型依赖）。

## V3 清单规范、积分与文案红线

同一份 `steps` 数组同时驱动引导中心的任务列表/流程节点与页面内交互聚光灯卡，禁止写入长段落、多句说明或口号：

| 字段 | 推荐值 / 长度 | 开发态硬校验（`validateGuideRegistry`） | 用途 |
| --- | --- | --- | --- |
| `manifest.sceneId` | 与模块域匹配的 `GuideSceneId` | 必须属于合法的 7 个场景 ID | 驱动对应模块动效微插画 |
| `manifest.steps` | 3–4 步 | 2–5 步 | 控制单模块学习节奏 |
| `step.nodeLabel` | 2–5 字（如 `新建任务`、`MCP 服务`） | `<= 8` 字符 | 流程图节点短标签 |
| `step.title` | `<= 12` 字 | `<= 16` 字符 | 聚光灯卡片动作标题 |
| `step.cue` | 单句大白话 `<= 26` 字 | `<= 36` 字符 | 聚光灯卡片唯一操作提示 |
| `step.points` | `15` / `20` / `25` | 必须为 `> 0` 的有限正数 | 步骤完成 XP 奖励 |

成长段位（`GUIDE_RANK_TIERS`）：
- `0%`：`初来乍到`
- `15%`：`空间新手`
- `40%`：`协作先锋`
- `75%`：`效率工匠`
- `100%`：`Crux 大师`

附加字段约定：
- `shortcutHint?: string`：可选按键徽标（如 `'C'`、`'Ctrl+K'`、`'/'`）。
- `interactive?: boolean`：高亮控件是否允许用户直接点击操作（绑定锚点时默认 `true`）。
- 凡主锚点或降级锚点含侧栏（`*Sidebar`、`*Nav`）的步骤，必须声明 `placement: 'right'`，防止气泡遮挡侧栏或上下溢出。

## 新增、演进与架构边界

1. **新增模块**：在 `types.ts` 的 `GuideModuleId`、`GuideSceneId` 与 `storage.ts` 的 `VALID_MODULE_IDS` 登记 ID，新增 `modules/<module>.ts` 并在 `modules/index.ts` 注册。
2. **绑定 DOM 锚点**：在 `anchors.ts` 添加语义键并在组件展开 `{...guideAnchorProps(GUIDE_ANCHORS.xxx)}`；严禁使用易碎 CSS 类名或文案选择器。
3. **版本递增**：仅微调措辞保持 `schemaVersion` 不变；增删步骤或调整核心路径时递增 `schemaVersion`，`reconcileModuleProgress` 会自动清理废弃步骤并保留匹配进度。
4. **降级与启动闭包边界**：
   - 步骤可通过 `isAvailable(ctx)` 在模块关闭等状态下自动跳过；所有锚点超时均不可见时平滑退化为无遮挡浮动指引卡。
   - 非 UI 核心文件禁止引入 `zod`、`effect`、`marked`、`@tiptap/*`、`src/shared/daemon/protocol.ts` 及任何 `.tsx` 文件；`milestones.ts` 保持仅被懒加载 UI 直接引用，确保 `npm run check:architecture` 稳定通过。
