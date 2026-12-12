import { useRef, useState, type JSX, type ReactNode } from 'react'
import { clsx } from 'clsx'
import { ArrowDown, ArrowUp, GripVertical, RotateCcw, ShoppingBag, Sparkles, X } from 'lucide-react'
import { Button, Modal, Segmented } from '../my/ui'
import { Select } from '../components/Select'
import { FlowIcon } from '@workspace/collaboration/icons'
import {
  resolveGlobalNavOrder,
  useSidebarPrefs,
  type GlobalNavKey,
  type SidebarBadgeStyle,
  type SidebarConfigurableKey,
  type SidebarVisibility
} from '@workspace/collaboration/sidebar-preferences'

interface GlobalNavMeta {
  key: GlobalNavKey
  label: string
  icon: ReactNode
  supportsBadged?: boolean
}

const GLOBAL_NAV_META: Record<GlobalNavKey, GlobalNavMeta> = {
  inbox: { key: 'inbox', label: '收件箱', icon: <FlowIcon name="inbox" size={15} />, supportsBadged: true },
  'my-tasks': { key: 'my-tasks', label: '我的任务', icon: <FlowIcon name="tasks" size={15} /> },
  chat: { key: 'chat', label: 'CruxBot', icon: <Sparkles size={15} /> },
  'all-agents': { key: 'all-agents', label: '全部 Agent', icon: <FlowIcon name="agents" size={15} /> },
  marketplace: { key: 'marketplace', label: '市场', icon: <ShoppingBag size={14} /> }
}

const VISIBILITY_OPTIONS_FULL: Array<{ value: SidebarVisibility; label: string }> = [
  { value: 'always', label: '始终显示' },
  { value: 'badged', label: '有角标时显示' },
  { value: 'never', label: '收进更多' }
]

const VISIBILITY_OPTIONS_SIMPLE: Array<{ value: SidebarVisibility; label: string }> = [
  { value: 'always', label: '始终显示' },
  { value: 'never', label: '收进更多' }
]

export function CustomizeSidebarModal({
  open,
  onClose
}: {
  open: boolean
  onClose: () => void
}): JSX.Element {
  const { badgeStyle, globalOrder, visibility, setBadgeStyle, setVisibility, moveGlobalItem, reset } = useSidebarPrefs()
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [overIndex, setOverIndex] = useState<number | null>(null)
  const dragFromGrip = useRef(false)

  const orderedKeys = resolveGlobalNavOrder(globalOrder)
  const resetDrag = (): void => {
    setDragIndex(null)
    setOverIndex(null)
    dragFromGrip.current = false
  }

  return (
    <Modal open={open} onClose={onClose} width={520} placement="center" ariaLabel="自定义侧栏">
      <div className="flex flex-col">
        <header className="flex items-center justify-between border-b border-my-line px-6 py-4">
          <div className="space-y-0.5">
            <h2 className="text-my-md font-semibold text-my-primary">自定义侧栏</h2>
            <p className="text-my-xs text-my-tertiary">调整导航顺序、角标风格，以及低频入口的自动显隐策略。</p>
          </div>
          <button
            type="button"
            aria-label="关闭自定义侧栏"
            onClick={onClose}
            className="my-icon-control text-my-icon-tertiary hover:text-my-primary"
          >
            <X size={15} />
          </button>
        </header>

        <div className="my-scrollbar max-h-[68vh] space-y-4 overflow-y-auto px-6 py-4">
          <section className="rounded-my-base border border-my-line bg-my-canvas">
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <div className="min-w-0">
                <div className="my-item-title">未读角标风格</div>
                <div className="my-item-description">切换为数字强提醒或柔和圆点低干扰模式。</div>
              </div>
              <Segmented value={badgeStyle} size="sm" ariaLabel="未读角标风格">
                {([
                  { value: 'count' as SidebarBadgeStyle, label: '数字' },
                  { value: 'dot' as SidebarBadgeStyle, label: '小圆点' }
                ]).map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={badgeStyle === opt.value}
                    onClick={() => setBadgeStyle(opt.value)}
                    className={clsx('my-segment my-segment-label whitespace-nowrap', badgeStyle === opt.value ? 'text-my-primary' : 'text-my-secondary')}
                  >
                    {opt.label}
                  </button>
                ))}
              </Segmented>
            </div>
          </section>

          <section className="space-y-1.5">
            <div className="flex items-center justify-between px-0.5 text-my-xs text-my-secondary">
              <span>全局入口（拖抓手或点箭头调序）</span>
              <span className="text-my-2xs text-my-tertiary">隐藏项自动收纳在底部「更多」</span>
            </div>
            <div className="overflow-hidden rounded-my-base border border-my-line bg-my-canvas divide-y divide-my-line">
              {orderedKeys.map((key, index) => {
                const meta = GLOBAL_NAV_META[key]
                const current = visibility[key] ?? 'always'
                const options = meta.supportsBadged ? VISIBILITY_OPTIONS_FULL : VISIBILITY_OPTIONS_SIMPLE
                return (
                  <div
                    key={key}
                    draggable
                    onDragStart={(event) => {
                      if (!dragFromGrip.current) {
                        event.preventDefault()
                        return
                      }
                      event.dataTransfer.effectAllowed = 'move'
                      setDragIndex(index)
                    }}
                    onDragOver={(event) => {
                      event.preventDefault()
                      if (dragIndex !== null) setOverIndex(index)
                    }}
                    onDrop={(event) => {
                      event.preventDefault()
                      if (dragIndex !== null && dragIndex !== index) moveGlobalItem(dragIndex, index)
                      resetDrag()
                    }}
                    onDragEnd={resetDrag}
                    className={clsx(
                      'flex items-center gap-2 px-3 py-2 transition-colors',
                      dragIndex === index && 'opacity-40',
                      overIndex === index && dragIndex !== null && dragIndex !== index && 'bg-my-navigation-selected'
                    )}
                  >
                    <span
                      onMouseDown={() => { dragFromGrip.current = true }}
                      onMouseUp={() => { dragFromGrip.current = false }}
                      className="cursor-grab text-my-icon-tertiary hover:text-my-primary active:cursor-grabbing"
                      title={`拖动调整「${meta.label}」顺序`}
                    >
                      <GripVertical size={14} />
                    </span>
                    <span className={clsx('inline-flex shrink-0 items-center text-my-icon-secondary', current === 'never' && 'opacity-50')}>
                      {meta.icon}
                    </span>
                    <span className={clsx('my-item-title min-w-0 flex-1 truncate', current === 'never' && 'opacity-60')}>
                      {meta.label}
                    </span>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        aria-label={`上移 ${meta.label}`}
                        disabled={index === 0}
                        onClick={() => moveGlobalItem(index, index - 1)}
                        className="my-icon-control text-my-icon-tertiary hover:text-my-primary disabled:opacity-30"
                      >
                        <ArrowUp size={12} />
                      </button>
                      <button
                        type="button"
                        aria-label={`下移 ${meta.label}`}
                        disabled={index === orderedKeys.length - 1}
                        onClick={() => moveGlobalItem(index, index + 1)}
                        className="my-icon-control text-my-icon-tertiary hover:text-my-primary disabled:opacity-30"
                      >
                        <ArrowDown size={12} />
                      </button>
                    </div>
                    <Select
                      size="sm"
                      ariaLabel={`${meta.label} 显示策略`}
                      className="w-[126px] shrink-0"
                      value={current}
                      onChange={(val) => setVisibility(key as SidebarConfigurableKey, val as SidebarVisibility)}
                      options={options}
                    />
                  </div>
                )
              })}
            </div>
          </section>

          <section className="space-y-1.5">
            <div className="px-0.5 text-my-xs text-my-secondary">空间动态入口</div>
            <div className="rounded-my-base border border-my-line bg-my-canvas px-3.5 py-2.5">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="my-item-title">分拣台</div>
                  <div className="my-item-description">设为「有角标时显示」后，仅在有待分拣任务时自动浮现。</div>
                </div>
                <Select
                  size="sm"
                  ariaLabel="分拣台显示策略"
                  className="w-[126px] shrink-0"
                  value={visibility.triage}
                  onChange={(val) => setVisibility('triage', val as SidebarVisibility)}
                  options={VISIBILITY_OPTIONS_FULL}
                />
              </div>
            </div>
          </section>
        </div>

        <footer className="flex items-center justify-between border-t border-my-line px-6 py-3">
          <Button size="sm" variant="ghost" onClick={reset}>
            <RotateCcw size={13} />
            恢复默认
          </Button>
          <Button size="sm" variant="primary" onClick={onClose}>
            完成
          </Button>
        </footer>
      </div>
    </Modal>
  )
}
