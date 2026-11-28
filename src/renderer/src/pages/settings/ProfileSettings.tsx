import { useRef, useState, type JSX } from 'react'
import { Check } from 'lucide-react'
import { FeedbackNotice } from '../../my/FeedbackNotice'
import { Avatar, Button } from '../../my/ui'
import { readUserAvatar, USER_AVATARS, useUserProfile, writeUserAvatar, type UserAvatarId } from '../../my/user-profile'
import { PreferenceRow, PreferenceSection } from './PreferenceSection'

const avatarIds = Object.keys(USER_AVATARS) as UserAvatarId[]

export function ProfileSettings(): JSX.Element {
  const { name, avatarId, storageKey } = useUserProfile()
  return <div className="preferences-page">
    <PreferenceSection id="preferences-profile-avatar" title="头像">
      {storageKey ? <AvatarPreferences key={storageKey} name={name} avatarId={avatarId} storageKey={storageKey} />
        : <p className="my-item-description py-4">账号身份暂未确认。确认后可以设置头像。</p>}
    </PreferenceSection>
  </div>
}

function AvatarPreferences({ name, avatarId, storageKey }: { name: string; avatarId: UserAvatarId | null; storageKey: string }): JSX.Element {
  const [undo, setUndo] = useState<{ previous: UserAvatarId | null; current: UserAvatarId | null } | null>(null)
  const [saveFailed, setSaveFailed] = useState(false)
  const options = useRef<HTMLDivElement>(null)

  const save = (next: UserAvatarId | null, isUndo = false): boolean => {
    const current = readUserAvatar(storageKey)
    if (current === next || (isUndo && current !== undo?.current)) return false
    try {
      writeUserAvatar(storageKey, next)
      setUndo(isUndo ? null : { previous: current, current: next })
      setSaveFailed(false)
      return true
    } catch {
      setSaveFailed(true)
      return false
    }
  }

  const restore = (next: UserAvatarId | null, isUndo = false): void => {
    if (!save(next, isUndo)) return
    const target = next ? `button[data-avatar-id="${next}"]` : 'button'
    options.current?.querySelector<HTMLButtonElement>(target)?.focus()
  }

  return <PreferenceRow label={name} detail={<>
    <div ref={options} className="profile-avatar-options" role="group" aria-label="选择头像">
      {avatarIds.map((id) => {
        const { label, src } = USER_AVATARS[id]
        return <button key={id} type="button" data-avatar-id={id} className="appearance-theme profile-avatar-choice"
          aria-pressed={avatarId === id} onClick={() => save(id)}>
          <img src={src} alt="" width={56} height={56} draggable={false} />
          <span className="my-item-description">{label}</span>
          {avatarId === id && <Check size={14} aria-hidden="true" />}
        </button>
      })}
    </div>
    {saveFailed && <FeedbackNotice variant="inline" title="头像未能保存，请重试。" />}
  </>}>
    {undo && undo.current === avatarId && <Button variant="ghost" size="sm" onClick={() => restore(undo.previous, true)}>撤销</Button>}
    <Button variant="ghost" size="sm" disabled={avatarId === null} onClick={() => restore(null)}>恢复默认</Button>
    <Avatar name={name} src={avatarId ? USER_AVATARS[avatarId].src : undefined}
      color="var(--my-avatar-bg)" size={40} />
  </PreferenceRow>
}
