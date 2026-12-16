/**
 * 语义化引导锚点注册表：
 * UI 组件通过 `guideAnchorProps(GUIDE_ANCHORS.xxx)` 绑定 `data-guide-id`，
 * 指引清单通过同一字面量联合类型引用，避免依赖易碎的 CSS 选择器或文案匹配。
 * 删改锚点会在 TypeScript 编译阶段直接报错。
 */
export const GUIDE_ANCHORS = {
  // 全局外壳与导航入口
  railWorkspace: 'rail.workspace',
  railChat: 'rail.chat',
  railKnowledge: 'rail.knowledge',
  railMachines: 'rail.machines',
  railIntegrations: 'rail.integrations',
  railSettings: 'rail.settings',
  accountMenuTrigger: 'shell.account-menu',
  commandPaletteTrigger: 'shell.command-palette',
  teamSwitcher: 'shell.team-switcher',

  // 工作台与团队协作（crux）
  workspaceSidebar: 'workspace.sidebar',
  workspaceHeader: 'workspace.header',
  workspaceOverview: 'workspace.overview',
  workspaceTasks: 'workspace.tasks',
  workspaceCreateTask: 'workspace.create-task',
  workspaceAgents: 'workspace.agents',
  workspaceSpaceConfig: 'workspace.space-config',

  // AI 对话与工程协作（chat）
  chatSidebar: 'chat.sidebar',
  chatWorkdir: 'chat.workdir',
  chatComposer: 'chat.composer',
  chatModelPicker: 'chat.model-picker',
  chatRightPanel: 'chat.right-panel',

  // 资料空间与产物（knowledge）
  knowledgeSidebar: 'knowledge.sidebar',
  knowledgeSearch: 'knowledge.search',
  knowledgeUpload: 'knowledge.upload',
  knowledgeHitTest: 'knowledge.hit-test',
  knowledgePersonal: 'knowledge.personal',

  // 机器与 Runtime 中心（machines）
  machinesHeader: 'machines.header',
  machinesRuntimeList: 'machines.runtime-list',
  machinesDefaultSlot: 'machines.default-slot',
  machinesDaemonStatus: 'machines.daemon-status',

  // 应用集成（integrations）
  integrationsNav: 'integrations.nav',
  integrationsOverview: 'integrations.overview',
  integrationsSearch: 'integrations.search',

  // 设置、模型与效率控制（settings / models / gateway）
  settingsNav: 'settings.nav',
  settingsSearch: 'settings.search',
  settingsModels: 'settings.models',
  settingsUsage: 'settings.usage',
  settingsGateway: 'settings.gateway',
  settingsOnboardingBtn: 'settings.onboarding-btn'
} as const

export type GuideAnchorKey = keyof typeof GUIDE_ANCHORS
export type GuideAnchorId = (typeof GUIDE_ANCHORS)[GuideAnchorKey]

export const GUIDE_ANCHOR_ID_SET: ReadonlySet<string> = new Set<string>(Object.values(GUIDE_ANCHORS))

/** 返回可直接展开到 JSX 元素上的语义锚点属性。 */
export function guideAnchorProps(id: GuideAnchorId): { readonly 'data-guide-id': GuideAnchorId } {
  return { 'data-guide-id': id }
}
