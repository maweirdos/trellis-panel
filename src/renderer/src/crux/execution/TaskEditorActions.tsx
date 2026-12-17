import { useEffect, useRef, useState, type JSX } from 'react'
import { Check, ChevronDown, CodeXml, Copy, FolderOpen, Loader2, Settings2 } from 'lucide-react'
import type { TaskEditorRequest, TaskEditorResponse } from '@shared/task-editor'
import { Button } from '../../my/ui'
import { useInteractionGuard, useInteractionSignal } from '../../utils/interaction-scope'
import { ActionMenu } from '../ActionMenu'
import { taskExecutionApi } from './api'

type EditorTarget = {
  sessionId: string
  memberKey: string
  location?: TaskEditorRequest['location']
  integrationId?: string
  members?: { value: string; label: string }[]
}

function feedback(result: TaskEditorResponse): string {
  switch (result.status) {
    case 'requested': return `已向 ${result.editor} 发出打开请求`
    case 'configured': return `默认 IDE 已设为 ${result.editor}`
    case 'folderOpened': return '已打开任务目录'
    case 'pathCopied': return '已复制路径'
    case 'canceled': return ''
  }
}

export function TaskEditorActions(props: EditorTarget): JSX.Element {
  return <EditorControls key={JSON.stringify([props.sessionId, props.memberKey, props.location, props.integrationId])} {...props} />
}

function EditorControls({ sessionId, memberKey, location, integrationId, members }: EditorTarget): JSX.Element {
  const canInteract = useInteractionGuard()
  const signal = useInteractionSignal()
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [failure, setFailure] = useState<{ key: string; error: string }>()
  const target = failure?.key ?? memberKey
  useEffect(() => {
    if (!message) return
    const timeout = window.setTimeout(() => setMessage(''), 2200)
    return () => window.clearTimeout(timeout)
  }, [message])

  async function run(action: TaskEditorRequest['action'], key = target): Promise<void> {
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
      const result = await client.editor({ sessionId, memberKey: key, action, ...(location && { location }), ...(integrationId && { integrationId }) })
      if (!canInteract() || signal?.aborted) return
      if (!result.ok) setFailure({ key, error: result.error })
      else if (result.data.status !== 'canceled') {
        setMessage(feedback(result.data))
        setFailure(undefined)
      }
    } catch {
      if (canInteract() && !signal?.aborted) setFailure({ key, error: '未收到操作结果，请核对本机状态。' })
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  const multiple = members && members.length > 1
  const icon = busy ? <Loader2 size={15} className="motion-safe:animate-spin" />
    : message ? <Check size={15} className="my-check-draw text-my-success-text" /> : <CodeXml size={15} />
  return <>
    <div className="inline-flex shrink-0 items-center">
      {!multiple && <Button size="sm" variant="ghost" aria-label="在 IDE 中打开" title={message || '在 IDE 中打开'}
        aria-disabled={busy} aria-busy={busy} onClick={() => void run('open')}>
        {icon}<span className="te-ide-label">{members ? 'IDE' : '在 IDE 中打开'}</span>
      </Button>}
      <ActionMenu width={multiple ? 260 : 188}
        trigger={({ open, toggle }) => (
          <Button size="sm" variant="ghost" aria-label={multiple ? '在 IDE 中打开' : '选择 IDE 或操作任务目录'}
            title={message || (multiple ? '在 IDE 中打开' : '更多目录操作')}
            aria-expanded={open} aria-disabled={busy} onClick={busy ? undefined : toggle}>
            {multiple && <>{icon}<span className="te-ide-label">IDE</span></>}
            <ChevronDown size={12} />
          </Button>
        )}
        items={[
          ...(multiple ? [
            { kind: 'header' as const, id: 'open', label: '在 IDE 中打开' },
            ...members.map(item => ({ kind: 'item' as const, id: `repo-${item.value}`, label: item.label,
              icon: <CodeXml />, onSelect: () => void run('open', item.value) })),
            { kind: 'divider' as const, id: 'options' },
            { kind: 'header' as const, id: 'target', label: members.find(item => item.value === target)?.label ?? target },
          ] : []),
          { kind: 'item', id: 'folder', label: '打开目录', icon: <FolderOpen />, onSelect: () => void run('folder') },
          { kind: 'item', id: 'copy', label: '复制路径', icon: <Copy />, onSelect: () => void run('copy') },
          { kind: 'item', id: 'choose', label: '选择默认 IDE…', icon: <Settings2 />, onSelect: () => void run('choose') },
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
