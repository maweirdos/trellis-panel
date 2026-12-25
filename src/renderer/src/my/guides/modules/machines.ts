import { SquareTerminal } from 'lucide-react'
import { GUIDE_ANCHORS } from '@/my/guides/anchors'
import type { GuideModuleManifest } from '@/my/guides/types'

export const machinesGuide: GuideModuleManifest = {
  id: 'machines',
  schemaVersion: 1,
  order: 4,
  title: '机器与 Runtime',
  sceneId: 'machines',
  icon: SquareTerminal,
  stability: 'evolving',
  entryRoute: { kind: 'page', page: 'machines' },
  relatedPages: ['machines'],
  matchesRoute: (ctx) => ctx.page === 'machines',
  steps: [
    {
      id: 'machines-header',
      nodeLabel: '检测引擎',
      title: '探测本机引擎与环境状态',
      cue: '点击探测本机 CLI 引擎，查看可用状态与版本。',
      points: 20,
      interactive: true,
      route: { kind: 'page', page: 'machines' },
      anchor: GUIDE_ANCHORS.machinesHeader,
      fallbackAnchors: [GUIDE_ANCHORS.railMachines],
      placement: 'bottom'
    },
    {
      id: 'machines-runtime-list',
      nodeLabel: '引擎列表',
      title: '选择并配置执行引擎',
      cue: '点选具体引擎查看详情，按提示完成登录、测试或升级。',
      points: 20,
      interactive: true,
      route: { kind: 'page', page: 'machines', ensureSidebarOpen: true },
      anchor: GUIDE_ANCHORS.machinesRuntimeList,
      fallbackAnchors: [GUIDE_ANCHORS.machinesHeader, GUIDE_ANCHORS.railMachines],
      placement: 'right'
    },
    {
      id: 'machines-daemon-status',
      nodeLabel: '守护状态',
      title: '查看守护进程与默认槽',
      cue: '确认后台服务在线状态，可在此设默认引擎和审批级别。',
      points: 20,
      interactive: true,
      route: { kind: 'page', page: 'machines' },
      anchor: GUIDE_ANCHORS.machinesDaemonStatus,
      fallbackAnchors: [GUIDE_ANCHORS.machinesDefaultSlot, GUIDE_ANCHORS.machinesHeader, GUIDE_ANCHORS.railMachines],
      placement: 'bottom'
    }
  ]
}
