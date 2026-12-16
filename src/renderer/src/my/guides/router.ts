import { resolveSpaceModules } from '@shared/crux-space-presets'
import { hasIpc } from '../../api'
import { getRuntimeInventorySnapshot } from '../../acp/useRuntimeInventoryRefresh'
import { useCrux } from '../../crux/store'
import type { KbSection } from '../../knowledge/v2/kb-v2-store'
import { useApp } from '../../store'
import { preloadPage } from '../layout/page-registry'
import { projectNameFromPath } from '../navigation'
import { useMy } from '../store'
import type { GuideContext, GuideRouteTarget } from './types'

let cachedKbSection: KbSection = 'kb'

function countReadyRuntimes(): number {
  return getRuntimeInventorySnapshot().filter(
    (agent) => agent.launchKind !== 'custom' && agent.id !== 'opencode' && agent.available && !agent.setupRequired
  ).length
}

/** 读取当前渲染层的实时上下文快照，用于模块匹配、前置提示与步骤可用性守卫。 */
export function readGuideContext(): GuideContext {
  const app = useApp.getState()
  const my = useMy.getState()
  const crux = useCrux.getState()
  const root = app.snapshot?.meta.root ?? null
  const spaces = crux.snapshot?.spaces ?? []
  const currentSpace = spaces.find((item) => item.id === crux.currentSpaceId) ?? spaces[0]

  return {
    page: app.page,
    cruxModule: crux.module,
    settingsView: my.settingsView,
    kbSection: cachedKbSection,
    hasIpc,
    hasProject: Boolean(root),
    projectName: root ? projectNameFromPath(root) : null,
    workspaceMode: crux.workspaceContext.state,
    isTeamWorkspace: crux.workspaceContext.state !== 'local',
    isTeamConnected: crux.workspaceContext.state === 'connected',
    currentSpaceId: currentSpace?.id ?? crux.currentSpaceId,
    currentSpaceName: currentSpace?.name ?? null,
    hasSpaces: spaces.length > 0,
    enabledSpaceModules: resolveSpaceModules(currentSpace),
    readyRuntimeCount: countReadyRuntimes(),
    sidebarCollapsed: my.sidebarCollapsed
  }
}

/**
 * 执行声明式路由目标：
 * 统一协调主路由（useApp）、工作台模块（useCrux）、设置/工具子视图（useMy）与知识库分区（useKbV2Ui），
 * 并在需要时先触发分包预热与临时展开侧栏。
 */
export function navigateToGuideTarget(target: GuideRouteTarget): void {
  if (target.kind === 'none') return

  const app = useApp.getState()
  const my = useMy.getState()

  if (target.ensureSidebarOpen && my.sidebarCollapsed) {
    // 不覆写用户持久化偏好，仅在引导期间临时展开侧栏以露出目标入口
    my.setSidebarCollapsed(false, false)
  }

  if (target.kind === 'crux-module') {
    preloadPage('crux')
    const crux = useCrux.getState()
    if (crux.openTaskId !== null) crux.openTask(null)
    if (crux.module !== target.module) crux.setModule(target.module)
    if (app.page !== 'crux') app.setPage('crux')
    return
  }

  preloadPage(target.page)

  if (target.settingsView && my.settingsView !== target.settingsView) {
    my.setSettingsView(target.settingsView)
  }
  if (target.knowledgeView && my.knowledgeView !== target.knowledgeView) {
    my.setKnowledgeView(target.knowledgeView)
  }
  if (target.toolView && my.toolView !== target.toolView) {
    my.setToolView(target.toolView)
  }
  if (target.agentView) {
    my.requestAgentView(target.agentView)
  }
  if (target.kbSection) {
    cachedKbSection = target.kbSection
    const section = target.kbSection
    void import('../../knowledge/v2/kb-v2-store')
      .then((mod) => {
        mod.useKbV2Ui.getState().setSection(section)
      })
      .catch(() => undefined)
  }

  if (app.page !== target.page || (target.page === 'chat' && app.privateCodeChat)) {
    app.setPage(target.page)
  }
}
