import { Play, Volume2, VolumeX } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import {
  playAttentionChime,
  playCompletionChime,
  updateThreadNotificationSettings,
  useThreadNotificationSettings,
} from '@/conversation-workbench/threadNotifications'
import { Button, Switch } from '@/my/ui'
import { PreferenceRow, PreferenceSection } from '@workspace/controls/PreferenceSection'

type AuditionKind = 'completion' | 'attention'

interface AuditionState {
  readonly kind: AuditionKind
  readonly ok: boolean
}

export function NotificationPreferences(): JSX.Element {
  const settings = useThreadNotificationSettings()
  const [audition, setAudition] = useState<AuditionState | null>(null)
  const timerRef = useRef<number | null>(null)

  const clearAudition = useCallback((): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    setAudition(null)
  }, [])

  useEffect(() => clearAudition, [clearAudition])

  const triggerAudition = (kind: AuditionKind): void => {
    clearAudition()
    const ok = kind === 'completion' ? playCompletionChime() : playAttentionChime()
    setAudition({ kind, ok })
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      setAudition(null)
    }, ok ? 900 : 1800)
  }

  const renderLabel = (kind: AuditionKind, idleText: string): string => {
    if (audition?.kind !== kind) return idleText
    return audition.ok ? '已播放' : '不可用'
  }

  const renderIcon = (kind: AuditionKind): JSX.Element => {
    if (audition?.kind !== kind) return <Play size={13} aria-hidden="true" />
    return audition.ok
      ? <Volume2 size={13} aria-hidden="true" />
      : <VolumeX size={13} className="text-my-danger-text" aria-hidden="true" />
  }

  return (
    <PreferenceSection id="preferences-notifications" title="后台通知与提示音">
      <PreferenceRow label="提示音效">
        <Switch
          label="提示音效"
          checked={settings.soundEnabled}
          onChange={(soundEnabled) => updateThreadNotificationSettings({ soundEnabled })}
        />
      </PreferenceRow>
      <PreferenceRow label="系统桌面通知">
        <Switch
          label="系统桌面通知"
          checked={settings.desktopEnabled}
          onChange={(desktopEnabled) => updateThreadNotificationSettings({ desktopEnabled })}
        />
      </PreferenceRow>
      <PreferenceRow label="试听提示音">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            aria-label="试听完成提示音"
            onClick={() => triggerAudition('completion')}
          >
            {renderIcon('completion')}
            <span>{renderLabel('completion', '完成提示音')}</span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            aria-label="试听审批提示音"
            onClick={() => triggerAudition('attention')}
          >
            {renderIcon('attention')}
            <span>{renderLabel('attention', '审批提示音')}</span>
          </Button>
        </div>
      </PreferenceRow>
    </PreferenceSection>
  )
}
