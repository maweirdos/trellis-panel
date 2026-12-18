import { Check, ChevronDown, CodeXml, Copy, FolderOpen, Loader2, Settings2 } from 'lucide-react'
import { useEffect, useRef, useState, type JSX } from 'react'
import { ActionMenu } from '@/crux/ActionMenu'
import { Button } from '@/my/ui'
import { useInteractionGuard, useInteractionSignal } from '@/utils/interaction-scope'
import type { TaskEditorCandidate, TaskEditorRequest, TaskEditorResponse } from '@shared/task-editor'
import { taskExecutionApi } from './api'

type EditorTarget = {
  sessionId: string
  memberKey: string
  location?: TaskEditorRequest['location']
  alternateLocation?: { readonly location: TaskEditorRequest['location']; readonly label: string }
  integrationId?: string
  members?: { value: string; label: string }[]
}

function feedback(result: TaskEditorResponse): string {
  switch (result.status) {
    case 'requested': return `已向 ${result.editor} 发出打开请求`
    case 'configured': return `默认 IDE 已设为 ${result.editor}`
    case 'folderOpened': return '已打开任务目录'
    case 'pathCopied': return '已复制路径'
    case 'detected':
    case 'canceled': return ''
  }
}

type DetectedState = {
  readonly saved: TaskEditorCandidate | null
  readonly candidates: readonly TaskEditorCandidate[]
}
let cachedDetectedState: DetectedState | null = null
let inFlightEditorDetect: Promise<DetectedState | null> | null = null

function requestDetectedEditors(
  sessionId: string,
  memberKey: string,
  location?: TaskEditorRequest['location'],
): Promise<DetectedState | null> {
  if (inFlightEditorDetect) return inFlightEditorDetect
  const client = taskExecutionApi()
  if (!client?.editor) return Promise.resolve(null)
  const pending = client.editor({
    sessionId,
    memberKey,
    action: 'detect',
    ...(location && { location }),
  }).then(result => {
    if (result.ok && result.data.status === 'detected') {
      const next: DetectedState = { saved: result.data.saved, candidates: result.data.candidates }
      cachedDetectedState = next
      return next
    }
    return null
  }).catch(() => null).finally(() => {
    if (inFlightEditorDetect === pending) inFlightEditorDetect = null
  })
  inFlightEditorDetect = pending
  return pending
}

export function prewarmTaskEditors(
  sessionId: string,
  memberKey: string,
  location?: TaskEditorRequest['location'],
): void {
  if (cachedDetectedState || inFlightEditorDetect) return
  void requestDetectedEditors(sessionId, memberKey, location)
}

function EditorAppIcon({ iconDataUrl, size = 14 }: { readonly iconDataUrl?: string; readonly size?: number }): JSX.Element {
  if (!iconDataUrl) return <CodeXml size={size} />
  return (
    <img
      src={iconDataUrl}
      alt=""
      width={size}
      height={size}
      aria-hidden="true"
      draggable={false}
      className="h-3.5 w-3.5 shrink-0 object-contain"
    />
  )
}

export function TaskEditorActions(props: EditorTarget): JSX.Element {
  return <EditorControls key={JSON.stringify([props.sessionId, props.memberKey, props.location, props.alternateLocation?.location, props.integrationId])} {...props} />
}

function EditorControls({ sessionId, memberKey, location, alternateLocation, integrationId, members }: EditorTarget): JSX.Element {
  const canInteract = useInteractionGuard()
  const signal = useInteractionSignal()
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [failure, setFailure] = useState<{ key: string; error: string }>()
  const [detected, setDetected] = useState<DetectedState | null>(() => cachedDetectedState)
  const detectingRef = useRef(false)
  const target = failure?.key ?? memberKey
  useEffect(() => {
    if (!message) return
    const timeout = window.setTimeout(() => setMessage(''), 2200)
    return () => window.clearTimeout(timeout)
  }, [message])

  async function refreshDetected(): Promise<void> {
    if (detectingRef.current || !canInteract()) return
    detectingRef.current = true
    try {
      const next = await requestDetectedEditors(sessionId, target, location)
      if (!canInteract() || signal?.aborted) return
      if (next) setDetected(next)
    } finally {
      detectingRef.current = false
    }
  }

  useEffect(() => {
    if (cachedDetectedState) return
    void refreshDetected()
  }, [])

  async function run(action: TaskEditorRequest['action'], key = target, loc = location, executable?: string): Promise<void> {
    if (pending.current || !canInteract()) return
    const client = taskExecutionApi()
    if (!client?.editor) {
      setFailure({ key, error: '请重启 Crux 桌面端后重试。' })
      return
    }
    pending.current = true
    setBusy(true)
    setMessage('')
    try {
      const sameLocation = loc === location
      const result = await client.editor({
        sessionId,
        memberKey: key,
        action,
        ...(loc && { location: loc }),
        ...(sameLocation && integrationId && { integrationId }),
        ...(executable && { executable }),
      })
      if (!canInteract() || signal?.aborted) return
      if (!result.ok) setFailure({ key, error: result.error })
      else if (result.data.status !== 'canceled' && result.data.status !== 'detected') {
        setMessage(feedback(result.data))
        setFailure(undefined)
        if (result.data.status === 'configured' && executable && detected) {
          const picked = detected.candidates.find(item => item.executable === executable)
          if (picked) {
            const optimistic: DetectedState = { saved: picked, candidates: detected.candidates }
            cachedDetectedState = optimistic
            setDetected(optimistic)
          }
        }
        if (result.data.status === 'configured' || result.data.status === 'requested') {
          void refreshDetected()
        }
      }
    } catch {
      if (canInteract() && !signal?.aborted) setFailure({ key, error: '未收到操作结果，请核对本机状态。' })
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  const multiple = members && members.length > 1
  const activeEditor = detected?.saved ?? detected?.candidates[0] ?? null
  const activeEditorName = activeEditor?.name
  const icon = busy ? <Loader2 size={15} className="motion-safe:animate-spin" />
    : message ? <Check size={15} className="my-check-draw text-my-success-text" />
      : <EditorAppIcon iconDataUrl={activeEditor?.iconDataUrl} size={15} />
  const alternateLabel = alternateLocation
    ? (activeEditorName ? alternateLocation.label.replace('IDE', activeEditorName) : alternateLocation.label)
    : undefined
  return <>
    <div className="inline-flex shrink-0 items-center">
      {!multiple && <Button size="sm" variant="ghost" aria-label={activeEditorName ? `在 ${activeEditorName} 中打开` : '在 IDE 中打开'}
        title={message || (activeEditorName ? `在 ${activeEditorName} 中打开` : '在 IDE 中打开')}
        aria-disabled={busy} aria-busy={busy} onClick={() => void run('open')}>
        {icon}<span className="te-ide-label">{members ? 'IDE' : activeEditorName ? `在 ${activeEditorName} 中打开` : '在 IDE 中打开'}</span>
      </Button>}
      <ActionMenu width={multiple ? 260 : alternateLocation || detected?.candidates.length ? 240 : 188}
        trigger={({ open, toggle }) => (
          <Button size="sm" variant="ghost" aria-label={multiple ? '在 IDE 中打开' : '选择 IDE 或操作任务目录'}
            title={message || (multiple ? '在 IDE 中打开' : '更多目录操作')}
            aria-expanded={open} aria-disabled={busy} onClick={busy ? undefined : () => {
              if (!open) void refreshDetected()
              toggle()
            }}>
            {multiple && <>{icon}<span className="te-ide-label">IDE</span></>}
            <ChevronDown size={12} />
          </Button>
        )}
        items={[
          ...(multiple ? [
            { kind: 'header' as const, id: 'open', label: activeEditorName ? `在 ${activeEditorName} 中打开` : '在 IDE 中打开' },
            ...members.map(item => ({ kind: 'item' as const, id: `repo-${item.value}`, label: item.label,
              icon: <EditorAppIcon iconDataUrl={activeEditor?.iconDataUrl} size={14} />, onSelect: () => void run('open', item.value) })),
            { kind: 'divider' as const, id: 'options' },
            { kind: 'header' as const, id: 'target', label: members.find(item => item.value === target)?.label ?? target },
          ] : alternateLocation ? [
            { kind: 'item' as const, id: 'open-alternate', label: alternateLabel ?? alternateLocation.label,
              icon: <EditorAppIcon iconDataUrl={activeEditor?.iconDataUrl} size={14} />,
              onSelect: () => void run('open', target, alternateLocation.location) },
            { kind: 'divider' as const, id: 'alternate-sep' },
          ] : []),
          { kind: 'item', id: 'folder', label: '打开目录', icon: <FolderOpen />, onSelect: () => void run('folder') },
          { kind: 'item', id: 'copy', label: '复制路径', icon: <Copy />, onSelect: () => void run('copy') },
          { kind: 'divider' as const, id: 'ide-sep' },
          ...(detected?.candidates.length ? [
            { kind: 'header' as const, id: 'ide-header', label: '默认 IDE' },
            ...detected.candidates.map(item => ({
              kind: 'item' as const,
              id: `ide-${item.executable}`,
              label: item.name,
              selected: activeEditor?.executable === item.executable,
              icon: <EditorAppIcon iconDataUrl={item.iconDataUrl} size={14} />,
              onSelect: () => void run('choose', target, location, item.executable),
            })),
          ] : []),
          { kind: 'item', id: 'choose', label: detected?.candidates.length ? '手动选择程序…' : '选择默认 IDE…', icon: <Settings2 />, onSelect: () => void run('choose') },
        ]}
      />
      <span role="status" className="sr-only">{message}</span>
    </div>
    {failure && <div className="te-editor-error my-decision-enter" role="alert">
      <span className="min-w-0 break-words">{failure.error}</span>
      <Button size="sm" variant="soft" disabled={busy} onClick={() => void run('choose')}>选择 IDE</Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => setFailure(undefined)}>关闭</Button>
    </div>}
  </>
}
