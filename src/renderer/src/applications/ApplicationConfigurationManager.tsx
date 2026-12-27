import { PackagePlus, Plus, Terminal, Trash2, X } from 'lucide-react'
import { useCallback, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { Button, DisclosureGrid, Modal, Tooltip, useRetainedValue } from '@/my/ui'
import { useInteractionGuard } from '@/utils/interaction-scope'
import type { ApplicationDefinition, ApplicationSummary } from '@shared/app-runtime'
import { ApplicationConfigForm, initialApplicationDraft, type ApplicationDraft, type SaveAction } from './ApplicationConfigForm'
import { applicationsGeneration, removeApplication, selectApplication, useApplications } from './useApplications'

type CachedConfiguration = { definition?: ApplicationDefinition; draft: ApplicationDraft; original: string; dirty: boolean; version: number }
type Notice = { kind: 'discard'; run?: ApplicationSummary } | { kind: 'delete'; definition: ApplicationDefinition }
const GROUPS = [{ kind: 'argv', label: '程序与参数' }, { kind: 'npm-script', label: 'npm 脚本' }, { kind: 'script', label: 'Shell 命令' }] as const

export function ApplicationConfigurationManager({ root, generation, definition, npm, onClose }: {
  root: string
  generation: number
  definition?: ApplicationDefinition
  npm: boolean
  onClose: (run?: ApplicationSummary) => void
}): JSX.Element {
  const state = useApplications()
  const canInteract = useInteractionGuard()
  const [selected, setSelected] = useState(definition?.id ?? (npm ? 'new:npm-script' : 'new:argv'))
  const cache = useRef(new Map<string, CachedConfiguration>())
  const [, update] = useState(0)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [saving, setSaving] = useState<SaveAction | null>(null)
  const retainedNotice = useRetainedValue(notice)
  const layout = useRef<HTMLDivElement>(null)
  const noticePanel = useRef<HTMLElement>(null)
  const priorFocus = useRef<HTMLElement | null>(null)
  const request = useRef(0)
  const revealSelection = useCallback((button: HTMLButtonElement | null) => {
    if (canInteract()) button?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [canInteract])

  const remember = (key: string): CachedConfiguration => {
    const saved = cache.current.get(key)
    if (saved) return saved
    const current = key.startsWith('new:') ? undefined : state.apps.find((app) => app.definition.id === key)?.definition
    const baseline = current ?? (definition?.id === key ? definition : undefined)
    const usesNpm = key === 'new:npm-script'
    const draft = initialApplicationDraft(baseline, usesNpm)
    const value = { definition: baseline, draft, original: JSON.stringify(draft), dirty: false, version: 0 }
    cache.current.set(key, value)
    return value
  }
  const entry = remember(selected)
  const busy = Boolean(state.busy[selected] || deleting || saving)

  const showNotice = (next: Notice): void => {
    priorFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setNotice(next)
    setError(null)
  }
  const finish = (run?: ApplicationSummary): void => {
    if ([...cache.current.values()].some((item) => item.dirty)) showNotice({ kind: 'discard', run })
    else onClose(run)
  }
  const requestClose = (): void => {
    if (saving || deleting) return
    if (notice) {
      setNotice(null)
      setError(null)
    } else finish()
  }
  useLayoutEffect(() => {
    layout.current?.toggleAttribute('inert', Boolean(notice))
    if (!canInteract()) return
    if (notice) {
      // Reversing an exit reuses the mounted button, so autoFocus only covers the first opening.
      noticePanel.current?.querySelector('button')?.focus({ preventScroll: true })
      return
    }
    if (!priorFocus.current) return
    const previous = priorFocus.current
    priorFocus.current = null
    const target = previous.isConnected && !previous.matches(':disabled') && previous !== document.body
      ? previous
      : layout.current?.querySelector<HTMLElement>('input:not(:disabled)')
    target?.focus({ preventScroll: true })
  }, [notice, canInteract])
  useLayoutEffect(() => () => { request.current += 1 }, [])

  const rememberDraft = useCallback((draft: ApplicationDraft): void => {
    const current = cache.current.get(selected)
    if (!current || current.draft === draft) return
    current.draft = draft
    current.dirty = JSON.stringify(draft) !== current.original
    update((version) => version + 1)
  }, [selected])
  const choose = (key: string): void => {
    if (busy || notice) return
    remember(key)
    setSelected(key)
    setError(null)
  }
  const onSaved = (saved: ApplicationSummary, run: boolean): void => {
    if (!canInteract() || applicationsGeneration() !== generation) return
    const appId = saved.definition.id
    const current = cache.current.get(selected)
    if (current) {
      const clean = initialApplicationDraft(saved.definition)
      current.definition = saved.definition
      current.draft = clean
      current.dirty = false
      current.original = JSON.stringify(clean)
      current.version += 1
      cache.current.delete(selected)
      cache.current.set(appId, current)
    }
    setSelected(appId)
    selectApplication(appId, generation)
    update((version) => version + 1)
    finish(run ? saved : undefined)
  }
  const selectedApp = state.apps.find((app) => app.definition.id === selected)
  const active = Boolean(selectedApp && ['unknown', 'cleanup-required', 'starting', 'running', 'stopping'].includes(selectedApp.processState))
  const canDelete = Boolean(entry.definition && selectedApp && !selectedApp.canStop && !active && !busy)
  const deleteSelected = async (): Promise<void> => {
    if (notice?.kind !== 'delete' || !canDelete || !canInteract()) return
    const operation = ++request.current
    setDeleting(true)
    setError(null)
    const failure = await removeApplication(notice.definition, generation)
    if (operation !== request.current || !canInteract() || applicationsGeneration() !== generation) return
    setDeleting(false)
    if (failure) {
      setError(failure)
      return
    }
    cache.current.delete(notice.definition.id)
    setSelected(state.apps.find((app) => app.definition.id !== notice.definition.id)?.definition.id ?? 'new:argv')
    setNotice(null)
  }
  const pendingKeys = [...cache.current.keys()].filter((key) => key.startsWith('new:'))
  const rows = [
    ...state.apps.map((app) => ({ key: app.definition.id, name: app.definition.name, kind: app.definition.launch.kind })),
    ...pendingKeys.map((key) => ({ key, name: cache.current.get(key)?.draft.name || '新建配置', kind: cache.current.get(key)?.draft.kind ?? 'argv' as const }))
  ]

  return <Modal open width="var(--my-run-config-width)" placement="center" ariaLabel={definition ? '编辑应用' : npm ? '导入 npm 脚本' : '添加应用'} onClose={requestClose}>
    <div className="my-run-config-manager">
      <header className="my-run-config-header">
        <h2 className="min-w-0 flex-1 text-my-lg font-medium text-my-primary">运行配置</h2>
        <button type="button" className="my-icon-control" aria-label="关闭应用配置" disabled={Boolean(saving) || deleting} onClick={requestClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <div ref={layout} className="my-run-config-layout">
        <aside className="my-run-config-sidebar" aria-label="运行配置列表">
          <div className="my-run-config-tools">
            <Tooltip label="添加程序配置"><button type="button" className="my-icon-control" aria-label="添加程序配置" disabled={busy} onClick={() => choose('new:argv')}><Plus size={15} /></button></Tooltip>
            <Tooltip label="导入 npm 脚本"><button type="button" className="my-icon-control" aria-label="添加 npm 配置" disabled={busy} onClick={() => choose('new:npm-script')}><PackagePlus size={15} /></button></Tooltip>
            <Tooltip label="删除当前配置"><button type="button" className="my-icon-control" aria-label="删除当前配置" disabled={!canDelete} onClick={() => entry.definition && showNotice({ kind: 'delete', definition: entry.definition })}><Trash2 size={15} /></button></Tooltip>
          </div>
          <div className="my-run-config-entries my-scrollbar">
            {GROUPS.map((group) => {
              const entries = rows.filter((row) => row.kind === group.kind)
              return entries.length > 0 && <section key={group.kind} aria-label={group.label}>
                <h3 className="px-2 py-2 text-my-xs font-medium text-my-tertiary">{group.label}</h3>
                {entries.map((row) => <button key={row.key} ref={selected === row.key ? revealSelection : undefined}
                  type="button" className={`my-run-config-entry ${selected === row.key ? 'is-selected' : ''}`}
                  aria-label={`编辑配置 ${row.name}`} aria-pressed={selected === row.key} disabled={busy} onClick={() => choose(row.key)}>
                  <Terminal size={14} className="shrink-0" /><span className="min-w-0 flex-1 truncate" title={row.name}>{row.name}</span>{cache.current.get(row.key)?.dirty && <span aria-label="未保存" className="my-run-config-dirty">•</span>}
                </button>)}
              </section>
            })}
          </div>
        </aside>
        <div className="my-run-config-detail">
          {active && <p role="status" className="my-run-config-running text-my-xs text-my-secondary">配置变更需重启生效</p>}
          <ApplicationConfigForm key={`${selected}:${entry.version}`} root={root} generation={generation}
            definition={entry.definition} initialDraft={entry.draft} runDisabled={active} saving={saving}
            onDraftChange={rememberDraft} onSavingChange={setSaving} onSaved={onSaved} onCancel={requestClose} />
        </div>
      </div>
      <DisclosureGrid className="my-run-config-confirm" open={Boolean(notice)}>
        {retainedNotice && (
          <section ref={noticePanel} className="my-run-config-notice my-scrollbar" role="alertdialog"
            aria-label={retainedNotice.kind === 'discard' ? '未保存的运行配置' : '删除应用配置'}>
            <h3 className="break-words text-my-md font-medium text-my-primary">
              {retainedNotice.kind === 'discard' ? '关闭将丢失未保存的更改' : `删除“${retainedNotice.definition.name}”的本机启动配置？`}
            </h3>
            {error && <p role="alert" className="my-application-message mt-3 text-my-danger-text">{error}</p>}
            <div className="mt-3 flex flex-wrap justify-end gap-2">
              <Button autoFocus variant="ghost" disabled={!notice || deleting} onClick={requestClose}>
                {retainedNotice.kind === 'discard' ? '继续编辑' : '取消'}
              </Button>
              {retainedNotice.kind === 'discard' ? (
                <Button variant="danger" disabled={!notice} onClick={() => { if (notice?.kind === 'discard') onClose(notice.run) }}>
                  {retainedNotice.run ? '放弃其他更改并运行' : '放弃更改并关闭'}
                </Button>
              ) : (
                <Button className="my-run-config-submit" variant="danger" disabled={!notice || !canDelete} aria-busy={deleting} onClick={() => void deleteSelected()}>
                  {deleting ? '删除中' : '删除'}
                </Button>
              )}
            </div>
          </section>
        )}
      </DisclosureGrid>
    </div>
  </Modal>
}
