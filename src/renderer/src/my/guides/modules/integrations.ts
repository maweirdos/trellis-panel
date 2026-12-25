import { LayoutGrid } from 'lucide-react'
import { GUIDE_ANCHORS } from '@/my/guides/anchors'
import type { GuideModuleManifest } from '@/my/guides/types'

export const integrationsGuide: GuideModuleManifest = {
  id: 'integrations',
  schemaVersion: 1,
  order: 5,
  title: '应用集成',
  sceneId: 'integrations',
  icon: LayoutGrid,
  stability: 'evolving',
  entryRoute: { kind: 'page', page: 'integrations', ensureSidebarOpen: true },
  relatedPages: ['integrations', 'jira'],
  matchesRoute: (ctx) => ctx.page === 'integrations' || ctx.page === 'jira',
  steps: [
    {
      id: 'integrations-nav',
      nodeLabel: '服务目录',
      title: '按分类浏览外部服务',
      cue: '按工单、仓库、通讯分组，点选平台即可开始接入。',
      points: 15,
      interactive: true,
      route: { kind: 'page', page: 'integrations', ensureSidebarOpen: true },
      anchor: GUIDE_ANCHORS.integrationsNav,
      fallbackAnchors: [GUIDE_ANCHORS.railIntegrations],
      placement: 'right'
    },
    {
      id: 'integrations-search',
      nodeLabel: '快速筛选',
      title: '搜索定位目标平台',
      cue: '输入平台名快速筛选目录，不用在一长串列表里慢慢找。',
      points: 15,
      interactive: true,
      route: { kind: 'page', page: 'integrations', ensureSidebarOpen: true },
      anchor: GUIDE_ANCHORS.integrationsSearch,
      fallbackAnchors: [GUIDE_ANCHORS.railIntegrations],
      placement: 'bottom'
    },
    {
      id: 'integrations-overview',
      nodeLabel: '连接管理',
      title: '管理账号授权与项目绑定',
      cue: '先连一次账号授权，再按项目绑定仓库，凭据仅存本机。',
      points: 20,
      route: { kind: 'page', page: 'integrations' },
      anchor: GUIDE_ANCHORS.integrationsOverview,
      fallbackAnchors: [GUIDE_ANCHORS.railIntegrations],
      placement: 'bottom'
    }
  ]
}
