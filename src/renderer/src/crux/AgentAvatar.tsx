import { Pencil } from 'lucide-react'
import { useId, useState, type JSX, type KeyboardEvent, type RefObject } from 'react'
import assistant from '@/assets/avatars/agent/assistant.webp'
import automation from '@/assets/avatars/agent/automation.webp'
import coordination from '@/assets/avatars/agent/coordination.webp'
import creamCassette from '@/assets/avatars/agent/cream-cassette.webp'
import data from '@/assets/avatars/agent/data.webp'
import design from '@/assets/avatars/agent/design.webp'
import documentation from '@/assets/avatars/agent/documentation.webp'
import engineering from '@/assets/avatars/agent/engineering.webp'
import operations from '@/assets/avatars/agent/operations.webp'
import orbitRing from '@/assets/avatars/agent/orbit-ring.webp'
import paperPlane from '@/assets/avatars/agent/paper-plane.webp'
import quality from '@/assets/avatars/agent/quality.webp'
import research from '@/assets/avatars/agent/research.webp'
import roseShell from '@/assets/avatars/agent/rose-shell.webp'
import skyCloud from '@/assets/avatars/agent/sky-cloud.webp'
import sproutPot from '@/assets/avatars/agent/sprout-pot.webp'
import { Dropdown, DropdownHeader, DropdownItem, Tooltip } from '@/my/ui'
import type { CruxAgentAvatarId } from '@shared/crux'

const AVATARS = {
  assistant: { description: '鼠尾草嫩芽', src: assistant },
  research: { description: '晴空护目镜', src: research },
  design: { description: '藕紫贝雷帽', src: design },
  engineering: { description: '丹宁天线', src: engineering },
  quality: { description: '蜜杏暖盔', src: quality },
  coordination: { description: '陶珊瑚耳麦', src: coordination },
  documentation: { description: '藏青圆框镜', src: documentation },
  data: { description: '冰湖信号冠', src: data },
  automation: { description: '焦糖发条', src: automation },
  operations: { description: '烟紫灯塔', src: operations },
  'sky-cloud': { description: '雾蓝云朵帽', src: skyCloud },
  'orbit-ring': { description: '雾紫星环', src: orbitRing },
  'sprout-pot': { description: '燕麦芽盆', src: sproutPot },
  'paper-plane': { description: '靛蓝折翼', src: paperPlane },
  'cream-cassette': { description: '奶油磁带', src: creamCassette },
  'rose-shell': { description: '柔玫海螺', src: roseShell }
} satisfies Record<CruxAgentAvatarId, { description: string; src: string }>

export function getAgentAvatarLabel(avatarId: CruxAgentAvatarId = 'assistant'): string {
  return (AVATARS[avatarId] ?? AVATARS.assistant).description
}

export function AgentAvatar({ avatarId = 'assistant', size }: { avatarId?: CruxAgentAvatarId; size: number }): JSX.Element {
  return <img src={(AVATARS[avatarId] ?? AVATARS.assistant).src} alt="" width={size} height={size} draggable={false} className="shrink-0 object-contain" />
}

const AVATAR_IDS = Object.keys(AVATARS) as CruxAgentAvatarId[]
const ARROW_OFFSET: Partial<Record<string, number>> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -4, ArrowDown: 4 }

function moveAvatarFocus(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button'))
  const index = buttons.findIndex(button => button === event.target)
  if (index < 0) return
  let next: HTMLButtonElement | undefined
  if (event.key === 'Home') next = buttons[0]
  else if (event.key === 'End') next = buttons.at(-1)
  else {
    const offset = ARROW_OFFSET[event.key]
    if (offset === undefined) return
    next = buttons[index + offset]
  }
  event.preventDefault()
  event.stopPropagation()
  next?.focus({ preventScroll: true })
  next?.scrollIntoView({ block: 'nearest' })
}

export function AgentAvatarPicker({
  id,
  value = 'assistant',
  onChange,
  disabled,
  size = 'lg',
  align = 'left',
  placement = 'bottom',
  triggerRef
}: {
  id?: string
  value?: CruxAgentAvatarId
  onChange: (value: CruxAgentAvatarId) => void
  disabled?: boolean
  size?: 'md' | 'lg'
  align?: 'left' | 'right'
  placement?: 'auto' | 'top' | 'bottom'
  triggerRef?: RefObject<HTMLButtonElement>
}): JSX.Element {
  const fallbackId = useId()
  const pickerId = id ?? fallbackId
  const optionsId = `${pickerId}-options`
  const [previewId, setPreviewId] = useState<CruxAgentAvatarId | null>(null)
  const avatarPx = size === 'md' ? 38 : 52
  const currentEntry = AVATARS[value] ?? AVATARS.assistant
  const activeLabel = (AVATARS[previewId ?? value] ?? currentEntry).description

  return (
    <Dropdown
      disabled={disabled}
      align={align}
      placement={placement}
      onOpenChange={(open) => {
        if (!open) setPreviewId(null)
      }}
      trigger={({ open, toggle }) => (
        <Tooltip label="更换头像" side="top">
          <button
            ref={triggerRef}
            id={pickerId}
            type="button"
            disabled={disabled}
            aria-label={`更换 Agent 头像，当前为${currentEntry.description}`}
            aria-expanded={open}
            aria-controls={open ? optionsId : undefined}
            onClick={toggle}
            className={`collab-avatar-trigger${size === 'md' ? ' is-compact' : ''}`}
          >
            <span className="collab-avatar-trigger-media">
              <AgentAvatar avatarId={value} size={avatarPx} />
            </span>
            <span className="collab-avatar-trigger-veil" aria-hidden="true">
              <Pencil size={14} />
            </span>
          </button>
        </Tooltip>
      )}
    >
      {(close) => (
        <div
          id={optionsId}
          role="group"
          aria-label="选择 Agent 头像"
          onMouseLeave={() => setPreviewId(null)}
        >
          <div className="collab-avatar-popover-header">
            <DropdownHeader>选择头像</DropdownHeader>
            <span className="collab-avatar-popover-name">{activeLabel}</span>
          </div>
          <div className="collab-avatar-grid" onKeyDown={moveAvatarFocus}>
            {AVATAR_IDS.map((avatarId) => (
              <div
                key={avatarId}
                onMouseEnter={() => setPreviewId(avatarId)}
                onFocus={() => setPreviewId(avatarId)}
              >
                <DropdownItem
                  selected={avatarId === value}
                  icon={<AgentAvatar avatarId={avatarId} size={36} />}
                  onClick={() => {
                    close()
                    onChange(avatarId)
                  }}
                >
                  <span className="sr-only">{AVATARS[avatarId].description}</span>
                </DropdownItem>
              </div>
            ))}
          </div>
        </div>
      )}
    </Dropdown>
  )
}
