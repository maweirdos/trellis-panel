import { House } from 'lucide-react'
import { GUIDE_ANCHORS } from '@/my/guides/anchors'
import type { GuideModuleManifest } from '@/my/guides/types'

export const workspaceGuide: GuideModuleManifest = {
  id: 'workspace',
  schemaVersion: 1,
  order: 1,
  title: '工作台',
  sceneId: 'workspace',
  icon: House,
  stability: 'evolving',
  entryRoute: { kind: 'crux-module', module: 'overview', ensureSidebarOpen: true },
  relatedPages: ['crux', 'tasks'],
  matchesRoute: (ctx) => ctx.page === 'crux' || ctx.page === 'tasks',
  steps: [
    {
      id: 'workspace-overview',
      nodeLabel: '空间概览',
      title: '看一眼空间全局状态',
      cue: '集中查看任务进度、阻塞项和 Agent 状态。',
      points: 15,
      route: { kind: 'crux-module', module: 'overview', ensureSidebarOpen: true },
      anchor: GUIDE_ANCHORS.workspaceOverview,
      fallbackAnchors: [GUIDE_ANCHORS.workspaceHeader, GUIDE_ANCHORS.railWorkspace],
      placement: 'bottom'
    },
    {
      id: 'workspace-tasks',
      nodeLabel: '视图切换',
      title: '切换列表与看板视角',
      cue: '同一批任务可随时切列表、看板或表格，并按条件筛选。',
      points: 20,
      interactive: true,
      route: { kind: 'crux-module', module: 'tasks', ensureSidebarOpen: true },
      anchor: GUIDE_ANCHORS.workspaceTasks,
      fallbackAnchors: [GUIDE_ANCHORS.workspaceHeader, GUIDE_ANCHORS.railWorkspace],
      placement: 'bottom'
    },
    {
      id: 'workspace-create-task',
      nodeLabel: '新建任务',
      title: '快速创建一条新任务',
      cue: '点这里或按 C 键建任务，填好需求和优先级就能开工。',
      points: 20,
      shortcutHint: 'C',
      interactive: true,
      route: { kind: 'crux-module', module: 'tasks' },
      anchor: GUIDE_ANCHORS.workspaceCreateTask,
      fallbackAnchors: [GUIDE_ANCHORS.workspaceTasks, GUIDE_ANCHORS.workspaceHeader, GUIDE_ANCHORS.railWorkspace],
      placement: 'bottom'
    },
    {
      id: 'workspace-agents',
      nodeLabel: '委派 Agent',
      title: '委派空间 Agent',
      cue: '按岗位配好 Agent，把任务直接派给它执行。',
      points: 25,
      interactive: true,
      route: { kind: 'crux-module', module: 'agents', ensureSidebarOpen: true },
      anchor: GUIDE_ANCHORS.workspaceAgents,
      fallbackAnchors: [GUIDE_ANCHORS.workspaceSidebar, GUIDE_ANCHORS.railWorkspace],
      placement: 'right',
      isAvailable: (ctx) => {
        if (!ctx.hasSpaces) return true
        if (!ctx.enabledSpaceModules.agents) {
          return { available: false, reason: '当前空间关闭了 Agent 模块，可在空间设置中开启。', skipInTour: true }
        }
        return true
      }
    }
  ]
}
