import { BookOpen } from 'lucide-react'
import { GUIDE_ANCHORS } from '@/my/guides/anchors'
import type { GuideModuleManifest } from '@/my/guides/types'

export const knowledgeGuide: GuideModuleManifest = {
  id: 'knowledge',
  schemaVersion: 1,
  order: 3,
  title: '资料空间',
  sceneId: 'knowledge',
  icon: BookOpen,
  stability: 'evolving',
  entryRoute: { kind: 'page', page: 'knowledge', kbSection: 'kb', ensureSidebarOpen: true },
  relatedPages: ['knowledge', 'creations', 'spec'],
  matchesRoute: (ctx) => ctx.page === 'knowledge' || ctx.page === 'creations' || ctx.page === 'spec',
  steps: [
    {
      id: 'knowledge-sidebar',
      nodeLabel: '切换分区',
      title: '切换知识库与个人产物',
      cue: '按集合归类团队文档，或切换到个人产物区回看。',
      points: 15,
      interactive: true,
      route: { kind: 'page', page: 'knowledge', kbSection: 'kb', ensureSidebarOpen: true },
      anchor: GUIDE_ANCHORS.knowledgeSidebar,
      fallbackAnchors: [GUIDE_ANCHORS.railKnowledge],
      placement: 'right'
    },
    {
      id: 'knowledge-upload',
      nodeLabel: '导入资料',
      title: '上传本地文件或抓网页',
      cue: '上传文档、PDF 或抓取网页，入库后自动切分索引。',
      points: 20,
      interactive: true,
      route: { kind: 'page', page: 'knowledge', kbSection: 'kb' },
      anchor: GUIDE_ANCHORS.knowledgeUpload,
      fallbackAnchors: [GUIDE_ANCHORS.railKnowledge],
      placement: 'bottom'
    },
    {
      id: 'knowledge-search',
      nodeLabel: '检索资料',
      title: '关键词快速检索资料',
      cue: '输入关键词筛选资料，选中片段可一键引用给对话。',
      points: 15,
      interactive: true,
      route: { kind: 'page', page: 'knowledge', kbSection: 'kb' },
      anchor: GUIDE_ANCHORS.knowledgeSearch,
      fallbackAnchors: [GUIDE_ANCHORS.railKnowledge],
      placement: 'bottom'
    },
    {
      id: 'knowledge-hit-test',
      nodeLabel: '命中测试',
      title: '验证知识检索召回效果',
      cue: '输入真实问题测召回得分，确认关键段落准确命中。',
      points: 25,
      interactive: true,
      route: { kind: 'page', page: 'knowledge', kbSection: 'hit-test' },
      anchor: GUIDE_ANCHORS.knowledgeHitTest,
      fallbackAnchors: [GUIDE_ANCHORS.knowledgeSearch, GUIDE_ANCHORS.railKnowledge],
      placement: 'bottom'
    }
  ]
}
