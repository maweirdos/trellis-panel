import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import { Bell, BellOff, Bot, MoreHorizontal, Play, Tag, Volume2, VolumeX } from 'lucide-react'
import { prefersReducedMotion } from '../my/motion'
import { Dropdown, DropdownDivider, DropdownHeader, DropdownItem } from '../my/ui'
import {
  playAttentionChime,
  playCompletionChime,
  updateThreadNotificationSettings,
  useThreadNotificationSettings,
} from './threadNotifications'

export type ChimeAuditionKind = 'completion' | 'attention'

interface AuditionState {
  readonly kind: ChimeAuditionKind
  readonly token: number
  readonly ok: boolean
}

const AUDITION_PLAY_MS = 540
const AUDITION_REDUCED_MS = 650
const AUDITION_ERROR_MS = 1800

function ChimeWaveIcon({ kind, token }: { readonly kind: ChimeAuditionKind; readonly token: number }): JSX.Element {
  return (
    <>
      <span key={token} className="conversation-chime-wave" data-kind={kind} aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <Volume2 size={14} className="conversation-chime-reduced-icon" aria-hidden="true" />
    </>
  )
}

export function ThreadNotificationMenu({ onTags, onAdopt }: { onTags?: () => void; onAdopt?: () => void }): JSX.Element {
  const settings = useThreadNotificationSettings()
  const [audition, setAudition] = useState<AuditionState | null>(null)
  const timerRef = useRef<number | null>(null)
  const tokenRef = useRef(0)

  const clearAudition = useCallback((): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    setAudition(null)
  }, [])

  useEffect(() => clearAudition, [clearAudition])

  const triggerAudition = (kind: ChimeAuditionKind): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    const ok = kind === 'completion' ? playCompletionChime() : playAttentionChime()
    const token = ++tokenRef.current
    setAudition({ kind, token, ok })
    const duration = !ok ? AUDITION_ERROR_MS : prefersReducedMotion() ? AUDITION_REDUCED_MS : AUDITION_PLAY_MS
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      if (tokenRef.current === token) setAudition(null)
    }, duration)
  }

  const renderAuditionIcon = (kind: ChimeAuditionKind): JSX.Element => {
    if (audition?.kind !== kind) return <Play size={14} aria-hidden="true" />
    if (!audition.ok) {
      return <VolumeX key={audition.token} size={14} className="my-shake conversation-chime-error-icon" aria-hidden="true" />
    }
    return <ChimeWaveIcon kind={kind} token={audition.token} />
  }

  const renderAuditionTrailing = (kind: ChimeAuditionKind): JSX.Element | undefined => {
    if (audition?.kind !== kind) return undefined
    if (!audition.ok) {
      return (
        <span className="conversation-chime-status" data-state="error">
          不可用
        </span>
      )
    }
    return (
      <>
        <span key={`sweep-${audition.token}`} className="conversation-chime-sweep" aria-hidden="true" />
        <span className="conversation-chime-status" data-state="playing">
          {prefersReducedMotion() ? '已播放' : '试听中'}
        </span>
      </>
    )
  }

  const auditionAnnouncement = !audition
    ? ''
    : !audition.ok
      ? '当前环境无法播放提示音'
      : audition.kind === 'completion'
        ? '正在试听完成提示音'
        : '正在试听审批提示音'

  const anyEnabled = settings.soundEnabled || settings.desktopEnabled
  const hasThreadActions = Boolean(onTags || onAdopt)

  return (
    <Dropdown
      align="right"
      width={300}
      onOpenChange={(open) => {
        if (!open) clearAudition()
      }}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="my-icon-control"
          title={hasThreadActions ? '会话操作与提醒设置' : anyEnabled ? '后台完成与审批提醒：已开启' : '后台完成与审批提醒：已静音'}
          aria-label={hasThreadActions ? '会话操作与提醒设置' : '后台完成与审批提醒设置'}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={toggle}
        >
          {hasThreadActions ? <MoreHorizontal size={16} aria-hidden="true" />
            : anyEnabled ? <Bell size={15} aria-hidden="true" /> : <BellOff size={15} aria-hidden="true" />}
        </button>
      )}
    >
      {close => (
        <>
          {onTags && <DropdownItem icon={<Tag size={14} />} onClick={() => { close(); onTags() }}>标签与置后提醒</DropdownItem>}
          {onAdopt && <DropdownItem icon={<Bot size={14} />} onClick={() => { close(); onAdopt() }}>交给 CruxBot 托管</DropdownItem>}
          {hasThreadActions && <DropdownDivider />}
          <DropdownHeader>后台提醒与提示音</DropdownHeader>
          <DropdownItem
            selected={settings.soundEnabled}
            icon={settings.soundEnabled
              ? <Volume2 size={14} aria-hidden="true" />
              : <VolumeX size={14} aria-hidden="true" />}
            description="后台完成或等待审批时播放柔和提示音"
            onClick={() => updateThreadNotificationSettings({ soundEnabled: !settings.soundEnabled })}
          >
            提示音效
          </DropdownItem>
          <DropdownItem
            selected={settings.desktopEnabled}
            icon={settings.desktopEnabled
              ? <Bell size={14} aria-hidden="true" />
              : <BellOff size={14} aria-hidden="true" />}
            description="窗口失焦或后台时弹出系统通知"
            onClick={() => updateThreadNotificationSettings({ desktopEnabled: !settings.desktopEnabled })}
          >
            桌面通知
          </DropdownItem>
          <DropdownDivider />
          <DropdownItem
            className="conversation-chime-item"
            icon={renderAuditionIcon('completion')}
            trailing={renderAuditionTrailing('completion')}
            onClick={() => triggerAudition('completion')}
          >
            试听完成提示音
          </DropdownItem>
          <DropdownItem
            className="conversation-chime-item"
            icon={renderAuditionIcon('attention')}
            trailing={renderAuditionTrailing('attention')}
            onClick={() => triggerAudition('attention')}
          >
            试听审批提示音
          </DropdownItem>
          <span className="sr-only" role="status" aria-live="polite">
            {auditionAnnouncement}
          </span>
        </>
      )}
    </Dropdown>
  )
}
