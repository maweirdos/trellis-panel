import { useState, type JSX } from 'react'
import { Camera, Check, Laptop, RotateCcw, Shuffle, UserRound, Users, X } from 'lucide-react'
import { hasIpc } from '../../api'
import { ConnectionPanel } from '../../crux/ConnectionPanel'
import { identityTone, orgMonogram } from '@workspace/collaboration/identity-tone'
import { FeedbackNotice } from '../../my/FeedbackNotice'
import { Button, Modal, Tooltip } from '../../my/ui'
import {
  ILLUSTRATED_USER_AVATAR_IDS,
  pickRandomUserAvatarId,
  readUserAvatar,
  USER_AVATARS,
  userAvatarBg,
  useUserProfile,
  writeUserAvatar,
  type UserAvatarId
} from '../../my/user-profile'
import { PreferenceRow, PreferenceSection } from '@workspace/controls/PreferenceSection'

function formatOriginHost(origin: string | null): string | null {
  if (!origin) return null
  try {
    return new URL(origin).host
  } catch {
    return origin
  }
}

export function ProfileSettings(): JSX.Element {
  const {
    name,
    avatarId,
    customAvatarId,
    defaultAvatarId,
    avatarSrc,
    avatarLabel,
    avatarBg,
    storageKey,
    isLocal,
    accountState,
    origin,
    projectName
  } = useUserProfile()

  const [pickerOpen, setPickerOpen] = useState(false)
  const [hoveredAvatarId, setHoveredAvatarId] = useState<UserAvatarId | null>(null)
  const [connectionsOpen, setConnectionsOpen] = useState(false)
  const [undo, setUndo] = useState<{ previous: UserAvatarId | null; current: UserAvatarId | null } | null>(null)
  const [saveFailed, setSaveFailed] = useState(false)

  const saveAvatar = (next: UserAvatarId | null, isUndo = false): boolean => {
    if (!storageKey) return false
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

  const handleRandomAvatar = (): void => {
    const next = pickRandomUserAvatarId(avatarId)
    saveAvatar(next)
  }

  const canUndo = Boolean(undo && undo.current === customAvatarId)
  const host = formatOriginHost(origin)
  const statusBadge = isLocal
    ? { label: '本机模式', tone: 'neutral' as const }
    : accountState === 'connected'
      ? { label: '团队账号 · 在线', tone: 'success' as const }
      : accountState === 'offline'
        ? { label: '团队账号 · 离线缓存', tone: 'warning' as const }
        : { label: '登录已过期', tone: 'danger' as const }

  const previewId = hoveredAvatarId ?? avatarId
  const previewMeta = USER_AVATARS[previewId]
  const previewBg = userAvatarBg(previewId)
  const previewCaption = previewId === avatarId
    ? (customAvatarId === null ? '当前使用 · 系统默认分配' : '当前使用')
    : previewId === defaultAvatarId
      ? '预览 · 系统默认头像'
      : '点击立即应用'

  return (
    <div className="preferences-page">
      <section className="profile-hero-card" aria-label="个人资料概览">
        <button
          type="button"
          className="profile-hero-avatar-btn"
          disabled={!storageKey}
          aria-label="更换头像"
          onClick={() => setPickerOpen(true)}
          style={{ background: avatarBg }}
        >
          <img key={avatarId} src={avatarSrc} alt="" width={64} height={64} draggable={false} className="profile-hero-avatar-img" />
          <span className="profile-hero-avatar-scrim" aria-hidden="true">
            <Camera size={16} />
          </span>
          <span className="profile-hero-avatar-badge" aria-hidden="true">
            <Camera size={11} />
          </span>
        </button>

        <div className="profile-hero-info">
          <div className="profile-hero-title-row">
            <h2 className="profile-hero-name">{name}</h2>
            <span className="profile-status-pill" data-tone={statusBadge.tone}>
              <span className="profile-status-dot" aria-hidden="true" />
              {statusBadge.label}
            </span>
          </div>
          <p className="profile-hero-meta">
            <span>{isLocal ? '本机工作台' : projectName ?? '团队工作区'}</span>
            <span aria-hidden="true">·</span>
            <span>头像：{avatarLabel}{customAvatarId === null ? '（系统默认）' : ''}</span>
          </p>
        </div>

        <div className="profile-hero-actions">
          {canUndo && (
            <Button variant="ghost" size="sm" onClick={() => saveAvatar(undo!.previous, true)}>
              <RotateCcw size={13} />
              撤销
            </Button>
          )}
          <Tooltip label="随机换一个插画头像" side="top">
            <Button variant="ghost" size="sm" disabled={!storageKey} onClick={handleRandomAvatar}>
              <Shuffle size={13} />
              随机
            </Button>
          </Tooltip>
          <Button variant="surface" size="sm" disabled={!storageKey} onClick={() => setPickerOpen(true)}>
            更换头像
          </Button>
        </div>
      </section>

      {saveFailed && <FeedbackNotice variant="inline" title="头像未能保存，请重试。" />}

      <PreferenceSection id="preferences-profile-identity" title="账号与工作环境">
        <PreferenceRow
          label="显示名称"
          hint={isLocal ? '来自当前设备的开发者配置，用于本机对话与协作记录' : '与当前登录的团队账号名称保持一致'}
        >
          <span className="profile-row-value">{name}</span>
        </PreferenceRow>

        <PreferenceRow
          label="当前团队"
          hint={isLocal ? '当前仅在本机保存，可随时登录团队账号加入团队' : host ? `已连接服务：${host}` : '当前已连接团队'}
        >
          <div className="profile-workspace-summary">
            {isLocal ? (
              <span className="profile-org-chip is-local" aria-hidden="true">
                <Laptop size={12} />
              </span>
            ) : (
              <span
                className="profile-org-chip collab-tone-solid"
                data-tone={identityTone(projectName ?? 'team')}
                aria-hidden="true"
              >
                {orgMonogram(projectName ?? 'T', 'T')}
              </span>
            )}
            <span className="profile-row-value">{isLocal ? '本机工作台' : projectName ?? '团队'}</span>
          </div>
          {hasIpc && (
            <Button variant="outline" size="sm" onClick={() => setConnectionsOpen(true)}>
              <Users size={13} />
              {isLocal ? '登录团队账号' : '管理团队'}
            </Button>
          )}
        </PreferenceRow>

        <PreferenceRow
          label="头像偏好"
          hint="系统会为每个账号自动分配默认插画头像，自定义选择按账号保存在当前设备"
        >
          <span className="profile-row-value">
            {avatarLabel}
            <span className="profile-row-muted">{customAvatarId === null ? ' · 默认' : ' · 自定义'}</span>
          </span>
          {customAvatarId !== null && (
            <Button variant="ghost" size="sm" onClick={() => saveAvatar(null)}>
              恢复默认
            </Button>
          )}
        </PreferenceRow>
      </PreferenceSection>

      <Modal
        open={pickerOpen}
        placement="center"
        width={564}
        ariaLabel="选择个人头像"
        onClose={() => {
          setHoveredAvatarId(null)
          setPickerOpen(false)
        }}
      >
        <div className="profile-picker-modal">
          <header className="profile-picker-header">
            <h2 className="profile-picker-title">选择个人头像</h2>
            <button
              type="button"
              className="my-icon-control"
              aria-label="关闭"
              onClick={() => {
                setHoveredAvatarId(null)
                setPickerOpen(false)
              }}
            >
              <X size={16} />
            </button>
          </header>

          <div className="profile-picker-stage">
            <div className="profile-picker-preview-disc" style={{ background: previewBg }}>
              <img key={previewId} src={previewMeta.src} alt="" width={64} height={64} draggable={false} className="profile-hero-avatar-img" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="profile-picker-preview-name">{previewMeta.label}</div>
              <div className="profile-picker-preview-sub">{previewCaption}</div>
            </div>
            <Button variant="ghost" size="sm" disabled={!storageKey} onClick={handleRandomAvatar}>
              <Shuffle size={13} />
              随机一个
            </Button>
          </div>

          <div className="profile-picker-grid" role="group" aria-label="插画头像列表">
            {ILLUSTRATED_USER_AVATAR_IDS.map((id) => {
              const { label, src } = USER_AVATARS[id]
              const selected = avatarId === id
              return (
                <Tooltip key={id} label={label} side="top">
                  <button
                    type="button"
                    data-avatar-id={id}
                    aria-label={label}
                    aria-pressed={selected}
                    className="profile-picker-tile"
                    data-selected={selected || undefined}
                    onMouseEnter={() => setHoveredAvatarId(id)}
                    onMouseLeave={() => setHoveredAvatarId((curr) => (curr === id ? null : curr))}
                    onFocus={() => setHoveredAvatarId(id)}
                    onBlur={() => setHoveredAvatarId((curr) => (curr === id ? null : curr))}
                    onClick={() => saveAvatar(id === defaultAvatarId ? null : id)}
                  >
                    <span className="profile-picker-disc" style={{ background: userAvatarBg(id) }}>
                      <img src={src} alt="" width={52} height={52} draggable={false} />
                    </span>
                    {selected && (
                      <span className="profile-picker-check" aria-hidden="true">
                        <Check size={11} strokeWidth={2.5} />
                      </span>
                    )}
                  </button>
                </Tooltip>
              )
            })}
          </div>

          <footer className="profile-picker-footer">
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="profile-picker-anon"
                aria-pressed={avatarId === 'anonymous'}
                data-selected={avatarId === 'anonymous' || undefined}
                onMouseEnter={() => setHoveredAvatarId('anonymous')}
                onMouseLeave={() => setHoveredAvatarId((curr) => (curr === 'anonymous' ? null : curr))}
                onClick={() => saveAvatar('anonymous')}
              >
                <UserRound size={13} />
                <span>匿名剪影</span>
              </button>
              {customAvatarId !== null && (
                <Button variant="ghost" size="sm" onClick={() => saveAvatar(null)}>
                  恢复默认
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              {canUndo && (
                <Button variant="ghost" size="sm" onClick={() => saveAvatar(undo!.previous, true)}>
                  撤销
                </Button>
              )}
              <Button variant="primary" size="sm" onClick={() => { setHoveredAvatarId(null); setPickerOpen(false) }}>
                完成
              </Button>
            </div>
          </footer>
        </div>
      </Modal>

      {hasIpc && (
        <ConnectionPanel
          hideTrigger
          open={connectionsOpen}
          initialStep={isLocal ? 'auth' : 'organizations'}
          onOpenChange={setConnectionsOpen}
        />
      )}
    </div>
  )
}
