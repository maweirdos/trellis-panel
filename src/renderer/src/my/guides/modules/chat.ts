import { MessageCircle } from 'lucide-react'
import { GUIDE_ANCHORS } from '@/my/guides/anchors'
import type { GuideModuleManifest } from '@/my/guides/types'

export const chatGuide: GuideModuleManifest = {
  id: 'chat',
  schemaVersion: 1,
  order: 2,
  title: 'AI 对话',
  sceneId: 'chat',
  icon: MessageCircle,
  stability: 'stable',
  entryRoute: { kind: 'page', page: 'chat', ensureSidebarOpen: true },
  relatedPages: ['chat', 'acp', 'channels'],
  matchesRoute: (ctx) => ctx.page === 'chat' || ctx.page === 'acp' || ctx.page === 'channels',
  steps: [
    {
      id: 'chat-sidebar',
      nodeLabel: '会话列表',
      title: '管理与检索历史会话',
      cue: '在这里新建、分组或搜索会话，打开原对话继续写草稿。',
      points: 15,
      interactive: true,
      route: { kind: 'page', page: 'chat', ensureSidebarOpen: true },
      anchor: GUIDE_ANCHORS.chatSidebar,
      fallbackAnchors: [GUIDE_ANCHORS.railChat],
      placement: 'right'
    },
    {
      id: 'chat-model-picker',
      nodeLabel: '选择模型',
      title: '选择或配置对话模型',
      cue: '缺模型时点「配置模型」，保存后点「回到刚才那句话」。',
      points: 20,
      interactive: true,
      route: { kind: 'page', page: 'chat' },
      anchor: GUIDE_ANCHORS.chatModelPicker,
      fallbackAnchors: [GUIDE_ANCHORS.chatComposer, GUIDE_ANCHORS.railChat],
      placement: 'top'
    },
    {
      id: 'chat-composer',
      nodeLabel: '发指令',
      title: '输入指令或拖入附件',
      cue: '直接提问、拖入文档图片，或引用资料空间片段开聊。',
      points: 20,
      interactive: true,
      route: { kind: 'page', page: 'chat' },
      anchor: GUIDE_ANCHORS.chatComposer,
      fallbackAnchors: [GUIDE_ANCHORS.railChat],
      placement: 'top'
    },
    {
      id: 'chat-workdir',
      nodeLabel: '工作目录',
      title: '选择对话的工作目录',
      cue: '新建对话时可选工程，切回原目录能继续编辑那里的草稿。',
      points: 25,
      interactive: true,
      route: { kind: 'page', page: 'chat' },
      anchor: GUIDE_ANCHORS.chatWorkdir,
      fallbackAnchors: [GUIDE_ANCHORS.chatRightPanel, GUIDE_ANCHORS.chatComposer, GUIDE_ANCHORS.railChat],
      placement: 'bottom'
    }
  ]
}
