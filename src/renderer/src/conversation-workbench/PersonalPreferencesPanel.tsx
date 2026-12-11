import { useEffect, useRef, useState, type JSX } from 'react'
import { Plus, Trash2, X } from 'lucide-react'
import { Button, Modal, Switch } from '../my/ui'
import { Field, textareaClass } from '../crux/ui'
import { personalPreferenceLimits, usePersonalPreferences } from './usePersonalPreferences'
import type { PersonalPreferenceApplied } from '../../../shared/conversation/preferences'
import { confirmDialog } from '../components/Dialogs'

/** 可复用的个人习惯编辑内容体（支持挂载于独立弹窗或 CruxBot 伴随抽屉中，保留账号隔离与透明披露）。 */
export function PersonalPreferencesContent({
  inDrawer = false,
}: {
  readonly inDrawer?: boolean
} = {}): JSX.Element {
  const { state, save, toggle, remove, clearUsage } = usePersonalPreferences()
  const [editing, setEditing] = useState<string | null>(null)
  const [text, setText] = useState('')
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const list = state.list
  const full = Boolean(list && list.preferences.length >= personalPreferenceLimits.count)
  const usage = state.usage
  const lastUsage = usage?.lastInjection ?? null
  const appliedById = new Map((list?.preferences ?? []).map(item => [item.id, item]))
  const lastUsageLabel = lastUsage
    ? lastUsage.applied.map(entry => appliedById.get(entry.id)?.text ?? '这条习惯已删除').join('；')
    : null
  const toggleLastUsage = (entry: PersonalPreferenceApplied): void => {
    const item = appliedById.get(entry.id)
    if (item?.enabled) void toggle(item)
  }

  useEffect(() => {
    if (!editing) return
    const timer = window.setTimeout(() => inputRef.current?.focus(), 30)
    return () => window.clearTimeout(timer)
  }, [editing])

  const submit = (): void => {
    const value = text.trim()
    if (!value || full && editing === 'new') return
    const existing = list?.preferences.find(item => item.id === editing)
    const id = editing === 'new' ? crypto.randomUUID() : editing
    if (!id) return
    void save(id, value, existing ? existing.revision : null).then(() => { setEditing(null); setText('') })
  }

  return (
    <div className="space-y-3">
      <p className="my-item-description">只在你明确保存后记录，影响之后在 Work 里发出的个人消息。内容保存在本机，按账号隔离，不会进入团队任务、材料或通知。</p>

      {state.error && <p role="alert" className="text-my-sm text-my-danger-text">{state.error}</p>}
      {state.list && (
        <p className="text-my-xs text-my-secondary tabular-nums">
          当前范围：{state.list.scope.label} · 启用 {list?.preferences.filter(item => item.enabled).length ?? 0} 条
        </p>
      )}
      {lastUsage && (
        <div className="space-y-1.5 rounded-my-base border border-my-line bg-my-layer-2 p-3">
          <p className="text-my-xs font-medium text-my-secondary">最近一次 Work 发送已带上（发给所选模型）</p>
          <p className="text-my-sm text-my-primary">{lastUsageLabel}</p>
          <p className="text-my-xs text-my-tertiary tabular-nums">
            {new Date(lastUsage.occurredAt).toLocaleString()} · 原命令 {lastUsage.commandId.slice(0, 8)}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="ghost" disabled={state.busy} onClick={() => lastUsage.applied.forEach(toggleLastUsage)}>暂停这些习惯</Button>
            <Button size="sm" variant="ghost" disabled={state.busy} onClick={() => {
              void confirmDialog({
                title: '清除使用记录？',
                message: '只删除本机最近一次注入记录；已发出的模型请求和已保存的习惯不受影响。',
                confirmText: '清除记录',
                danger: true,
              }).then((confirmed) => { if (confirmed) void clearUsage() })
            }}>清除记录</Button>
          </div>
        </div>
      )}

      <div className={inDrawer ? 'space-y-2' : 'my-scrollbar max-h-80 space-y-2 overflow-y-auto'}>
        {!list?.preferences.length && !state.loading
          ? <p className="rounded-my-base border border-my-line bg-my-layer-2 p-3 text-my-sm text-my-secondary">还没有保存过习惯。可以直接在聊天里说“记住，以后先给结论再给步骤”，或点下方添加。</p>
          : list?.preferences.map(item => (
            <div key={item.id} className="space-y-2 rounded-my-base border border-my-line bg-my-layer-2 p-3">
              {editing === item.id ? (
                <>
                  <Field label="编辑习惯">
                    <textarea
                      ref={inputRef}
                      className={textareaClass}
                      rows={3}
                      maxLength={personalPreferenceLimits.text}
                      value={text}
                      onChange={event => setText(event.target.value)}
                    />
                  </Field>
                  <div className="flex gap-2">
                    <Button size="sm" variant="primary" disabled={state.busy || !text.trim()} onClick={submit}>保存</Button>
                    <Button size="sm" variant="ghost" disabled={state.busy} onClick={() => { setEditing(null); setText('') }}>取消</Button>
                  </div>
                </>
              ) : (
                <>
                  <p className="my-chat-prose whitespace-pre-wrap text-my-sm">{item.text}</p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Switch label={item.enabled ? '暂停这条习惯' : '恢复这条习惯'} checked={item.enabled} disabled={state.busy} onChange={() => void toggle(item)} />
                    <span className="text-my-xs text-my-secondary">{item.enabled ? '已启用' : '已暂停'}</span>
                    <Button size="sm" variant="ghost" disabled={state.busy} onClick={() => { setEditing(item.id); setText(item.text) }}>编辑</Button>
                    <Button size="sm" variant="ghost" disabled={state.busy} onClick={() => {
                      void confirmDialog({
                        title: '删除这条习惯？',
                        message: '之后的新消息不再使用它；已发出的请求不会追改。',
                        confirmText: '删除',
                        danger: true,
                      }).then((confirmed) => { if (confirmed) void remove(item) })
                    }}>
                      <Trash2 size={13} aria-hidden="true" />删除
                    </Button>
                  </div>
                </>
              )}
            </div>
          ))}
      </div>

      {editing === 'new' && (
        <div className="space-y-2 rounded-my-base border border-my-line bg-my-layer-2 p-3">
          <Field label="新习惯">
            <textarea
              ref={inputRef}
              className={textareaClass}
              rows={3}
              maxLength={personalPreferenceLimits.text}
              value={text}
              placeholder="例如：回答先给结论，再给步骤"
              onChange={event => setText(event.target.value)}
            />
          </Field>
          <div className="flex gap-2">
            <Button size="sm" variant="primary" disabled={state.busy || !text.trim()} onClick={submit}>保存</Button>
            <Button size="sm" variant="ghost" disabled={state.busy} onClick={() => { setEditing(null); setText('') }}>取消</Button>
          </div>
        </div>
      )}

      {editing === null && (
        <Button size="sm" variant="outline" disabled={state.busy || full} onClick={() => { setEditing('new'); setText('') }}>
          <Plus size={14} aria-hidden="true" />添加习惯
        </Button>
      )}
      {full && <p className="text-my-xs text-my-secondary">最多保存 {personalPreferenceLimits.count} 条。</p>}
    </div>
  )
}

/** Plain Work chat preference panel: view, edit, pause, restore and delete explicitly saved habits. */
export function PersonalPreferencesPanel({ onClose }: { onClose(): void }): JSX.Element {
  return (
    <Modal open placement="center" width={520} ariaLabel="个人习惯" onClose={onClose}>
      <div className="space-y-4 p-5">
        <div className="flex items-center gap-3">
          <h2 className="my-item-title flex-1">个人习惯</h2>
          <button type="button" className="my-icon-control" aria-label="关闭" onClick={onClose}><X size={15} aria-hidden="true" /></button>
        </div>
        <PersonalPreferencesContent />
      </div>
    </Modal>
  )
}
