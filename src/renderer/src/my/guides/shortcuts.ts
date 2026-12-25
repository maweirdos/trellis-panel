import type { GuideShortcutGroup } from './types'

/**
 * 与应用实际键盘事件处理器保持一致的快捷键清单（对应 MyApp.tsx / App.tsx / CommandPaletteSurface.tsx / GuideSpotlightOverlay.tsx）。
 */
export const GUIDE_SHORTCUT_GROUPS: readonly GuideShortcutGroup[] = [
  {
    id: 'global',
    title: '全局导航与唤起',
    items: [
      {
        id: 'command-palette-ctrl-k',
        keys: ['Ctrl', 'K'],
        label: '打开命令面板，全局搜索任务、Agent、空间与页面',
        context: '全局可用（无模态弹窗时）'
      },
      {
        id: 'command-palette-slash',
        keys: ['/'],
        label: '快速唤起命令面板（同 Ctrl+K）',
        context: '非输入状态下生效'
      },
      {
        id: 'toggle-sidebar',
        keys: ['Ctrl', 'B'],
        label: '收起或展开上下文侧栏',
        context: '含侧栏的工作区页面'
      },
      {
        id: 'toggle-help',
        keys: ['?'],
        label: '打开或关闭帮助与指引中心',
        context: '非输入状态、无其他弹层时'
      }
    ]
  },
  {
    id: 'workspace',
    title: '工作区与列表操作',
    items: [
      {
        id: 'quick-create-task',
        keys: ['C'],
        label: '快速新建任务',
        context: '协作空间建团队任务，项目视图建本地任务'
      },
      {
        id: 'list-move',
        keys: ['↑', '↓'],
        label: '在列表、导航与命令面板结果中移动焦点'
      },
      {
        id: 'list-open',
        keys: ['Enter'],
        label: '打开或执行当前聚焦条目'
      },
      {
        id: 'palette-drilldown',
        keys: ['Tab'],
        label: '在命令面板中进入当前条目的快捷操作菜单',
        context: '任务、Agent、空间条目支持'
      }
    ]
  },
  {
    id: 'overlay',
    title: '浮层、引导与焦点',
    items: [
      {
        id: 'esc-close',
        keys: ['Esc'],
        label: '按层级逐层关闭当前弹窗、菜单、抽屉或交互式引导',
        context: '单次仅退出最顶层'
      },
      {
        id: 'tour-step',
        keys: ['←', '→'],
        label: '在实操引导中切换上一步或下一步',
        context: '焦点位于引导卡片内时生效'
      }
    ]
  }
]
