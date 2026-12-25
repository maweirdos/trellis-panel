import { Settings } from 'lucide-react'
import { GUIDE_ANCHORS } from '@/my/guides/anchors'
import type { GuideModuleManifest } from '@/my/guides/types'

export const settingsGuide: GuideModuleManifest = {
  id: 'settings',
  schemaVersion: 1,
  order: 6,
  title: '设置与控制',
  sceneId: 'settings',
  icon: Settings,
  stability: 'stable',
  entryRoute: { kind: 'page', page: 'settings', settingsView: 'preferences', ensureSidebarOpen: true },
  relatedPages: ['settings', 'models', 'gateway'],
  matchesRoute: (ctx) => ctx.page === 'settings' || ctx.page === 'models' || ctx.page === 'gateway',
  steps: [
    {
      id: 'settings-search',
      nodeLabel: '搜索设置',
      title: '关键词直达任意设置项',
      cue: '输主题、配额或归档等词直接过滤，不用层层翻菜单。',
      points: 15,
      interactive: true,
      route: { kind: 'page', page: 'settings', settingsView: 'preferences', ensureSidebarOpen: true },
      anchor: GUIDE_ANCHORS.settingsSearch,
      fallbackAnchors: [GUIDE_ANCHORS.settingsNav, GUIDE_ANCHORS.railSettings],
      placement: 'right'
    },
    {
      id: 'settings-models',
      nodeLabel: '模型供应商',
      title: '添加供应商和模型',
      cue: '按供应商要求填写地址和密钥，保存后添加或获取模型并启用。',
      points: 20,
      interactive: true,
      route: { kind: 'page', page: 'models', ensureSidebarOpen: true },
      anchor: GUIDE_ANCHORS.settingsModels,
      fallbackAnchors: [GUIDE_ANCHORS.railSettings],
      placement: 'bottom'
    },
    {
      id: 'settings-usage',
      nodeLabel: '用量配额',
      title: '查看用量与订阅配额',
      cue: '查看模型消耗趋势、估算费用和官方订阅配额。',
      points: 15,
      route: { kind: 'page', page: 'settings', settingsView: 'usage', ensureSidebarOpen: true },
      anchor: GUIDE_ANCHORS.settingsUsage,
      fallbackAnchors: [GUIDE_ANCHORS.railSettings],
      placement: 'bottom'
    },
    {
      id: 'settings-gateway',
      nodeLabel: 'MCP 服务',
      title: '启停与排查 MCP 工具',
      cue: '管理全局或项目级 MCP，按需扩展工具能力。',
      points: 15,
      interactive: true,
      route: { kind: 'page', page: 'gateway', ensureSidebarOpen: true },
      anchor: GUIDE_ANCHORS.settingsGateway,
      fallbackAnchors: [GUIDE_ANCHORS.railSettings],
      placement: 'bottom'
    }
  ]
}
