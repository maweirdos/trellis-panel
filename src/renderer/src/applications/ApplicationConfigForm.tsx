import { ChevronRight, FolderOpen, Loader2, Plus, Trash2 } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { api } from '@/api'
import { Select } from '@/components/Select'
import { Button, DisclosureGrid } from '@/my/ui'
import { useInteractionActive, useInteractionGuard } from '@/utils/interaction-scope'
import { applicationSaveSchema, type ApplicationConfig, type ApplicationDefinition, type ApplicationPort, type ApplicationSaveInput, type ApplicationSummary } from '@shared/app-runtime'
import { applicationsGeneration, saveApplication } from './useApplications'

type OverrideDraft = { key: string; action: 'keep' | 'replace' | 'clear'; value: string; existing: boolean }
export type ApplicationDraft = {
  id: string; name: string; cwd: string; kind: ApplicationConfig['launch']['kind']
  executable: string; args: string; command: string; script: string; envFiles: string; ports: string
  readiness: 'none' | 'tcp' | 'http'; host: '127.0.0.1' | '127.0.0.2' | '::1' | 'localhost'; port: string; url: string
  timeout: string; stopTimeout: string; overrides: OverrideDraft[]
  environmentSelection: ApplicationConfig['environment']['selection']; dependencyMode: ApplicationConfig['environment']['dependencies']; targetKeys: string
  workcopyAccess: ApplicationConfig['workcopyAccess']
}

export function initialApplicationDraft(definition?: ApplicationDefinition, npm = false): ApplicationDraft {
  const launch = definition?.launch
  const readiness = definition?.readiness
  return {
    id: definition?.id ?? '', name: definition?.name ?? '', cwd: definition?.cwd ?? '.', kind: launch?.kind ?? (npm ? 'npm-script' : 'argv'),
    executable: launch?.kind === 'argv' ? launch.executable : '', args: launch?.kind === 'argv' ? launch.args.join('\n') : '',
    command: launch?.kind === 'script' ? launch.command : '', script: launch?.kind === 'npm-script' ? launch.script : '',
    envFiles: definition?.envFiles.join('\n') ?? '', ports: definition?.ports.map(({ host, port }) => `${host.includes(':') ? `[${host}]` : host}:${port}`).join('\n') ?? '',
    environmentSelection: definition?.environment.selection ?? 'unknown', dependencyMode: definition?.environment.dependencies ?? 'unknown', targetKeys: definition?.environment.targetKeys.join('\n') ?? '',
    workcopyAccess: definition?.workcopyAccess ?? 'writer',
    readiness: readiness?.kind ?? 'none', host: readiness?.kind === 'tcp' ? readiness.host : '127.0.0.1',
    port: readiness?.kind === 'tcp' ? String(readiness.port) : '', url: readiness?.kind === 'http' ? readiness.url : '',
    timeout: readiness && readiness.kind !== 'none' ? String(readiness.timeoutMs / 1000) : '30', stopTimeout: String((definition?.stopTimeoutMs ?? 10000) / 1000),
    overrides: definition?.overrideKeys.map((key) => ({ key, action: 'keep', value: '', existing: true })) ?? []
  }
}

function Field({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return <label className="my-application-field"><span className="my-item-title">{label}</span>{children}</label>
}

function parsePorts(value: string): ApplicationPort[] {
  return value.split(/[\n,]+/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const match = /^(?:(127\.0\.0\.[12]|0\.0\.0\.0|\[::1\]|\[::\]):)?(\d+)$/.exec(line)
    if (!match) throw new Error('端口格式应为 8080 或 127.0.0.1:8080，每行一个。')
    const port = Number(match[2])
    if (port < 1 || port > 65535) throw new Error('端口必须介于 1 和 65535。')
    const host = (match[1] ?? '127.0.0.1').replace(/[\[\]]/g, '') as ApplicationPort['host']
    return { host, port }
  })
}

function directoryPath(root: string, cwd: string): string {
  return /^(?:[a-z]:[\\/]|[\\/])/i.test(cwd) ? cwd : `${root.replace(/[\\/]+$/, '')}/${cwd || '.'}`
}

export type SaveAction = 'save' | 'run'

export function ApplicationConfigForm({ root, generation, definition, initialDraft, runDisabled, saving, onDraftChange, onSavingChange, onSaved, onCancel }: {
  root: string
  generation: number
  definition?: ApplicationDefinition
  initialDraft: ApplicationDraft
  runDisabled: boolean
  saving: SaveAction | null
  onDraftChange: (draft: ApplicationDraft) => void
  onSavingChange: (saving: SaveAction | null) => void
  onSaved: (app: ApplicationSummary, run: boolean) => void
  onCancel: () => void
}): JSX.Element {
  const interactive = useInteractionActive()
  const canInteract = useInteractionGuard()
  const [draft, setDraft] = useState(initialDraft)
  const [error, setError] = useState<string | null>(null)
  const [scripts, setScripts] = useState<string[]>([])
  const [scriptsLoading, setScriptsLoading] = useState(false)
  const [scriptError, setScriptError] = useState<string | null>(null)
  const [scriptRetry, setScriptRetry] = useState(0)
  const [picking, setPicking] = useState(false)
  const mounted = useRef(true)
  const current = (): boolean => mounted.current && canInteract() && applicationsGeneration() === generation
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useLayoutEffect(() => { onDraftChange(draft) }, [draft, onDraftChange])
  const [advanced, setAdvanced] = useState(Boolean(definition?.overrideKeys.length || (definition?.readiness && definition.readiness.kind !== 'none')))
  const set = <K extends keyof ApplicationDraft>(key: K, value: ApplicationDraft[K]): void => { setDraft((current) => ({ ...current, [key]: value })); setError(null) }

  useLayoutEffect(() => {
    if (!interactive || draft.kind !== 'npm-script') return
    let live = true
    setScriptsLoading(true)
    setScriptError(null)
    setScripts([])
    void api.devtoolsListScripts(directoryPath(root, draft.cwd)).then((result) => {
      if (!live) return
      if (result.ok === true) setScripts(result.scripts.map((script) => script.name))
      else setScriptError(result.error ?? '未能读取 package.json 脚本。')
    }).catch(() => { if (live) setScriptError('脚本读取失败，请检查工作目录。') }).finally(() => { if (live) setScriptsLoading(false) })
    return () => { live = false }
  }, [root, draft.cwd, draft.kind, interactive, scriptRetry])

  const chooseDirectory = async (): Promise<void> => {
    setPicking(true)
    try {
      const selected = await api.pickProject()
      if (selected && current()) set('cwd', selected)
    } catch { if (current()) setError('目录选择未完成，请重试。') }
    finally { if (current()) setPicking(false) }
  }

  const saveDisabled = Boolean(saving || picking || (draft.kind === 'npm-script' && scriptsLoading))
  const save = async (action: SaveAction): Promise<void> => {
    if (!current() || saveDisabled || (action === 'run' && runDisabled)) return
    let input: ApplicationSaveInput
    try {
      const candidate = {
        config: {
          id: draft.id.trim(), name: draft.name.trim(), cwd: draft.cwd.trim() || '.',
          launch: draft.kind === 'argv' ? { kind: 'argv' as const, executable: draft.executable.trim(), args: draft.args ? draft.args.split(/\r?\n/) : [] }
            : draft.kind === 'script' ? { kind: 'script' as const, command: draft.command.trim() }
              : { kind: 'npm-script' as const, script: draft.script },
          envFiles: draft.envFiles.split(/\r?\n/).map((line) => line.trim()).filter(Boolean), ports: parsePorts(draft.ports),
          environment: { selection: draft.environmentSelection, dependencies: draft.dependencyMode, targetKeys: draft.dependencyMode === 'env-targets' ? draft.targetKeys.split(/[\s,]+/).filter(Boolean) : [] },
          workcopyAccess: draft.workcopyAccess,
          readiness: draft.readiness === 'none' ? { kind: 'none' as const }
            : draft.readiness === 'tcp' ? { kind: 'tcp' as const, host: draft.host, port: Number(draft.port), timeoutMs: Number(draft.timeout) * 1000 }
              : { kind: 'http' as const, url: draft.url.trim(), timeoutMs: Number(draft.timeout) * 1000 },
          stopTimeoutMs: Number(draft.stopTimeout) * 1000
        },
        expectedRevision: definition?.revision ?? null,
        overrides: draft.overrides.filter((row) => row.key.trim()).map((row) => row.action === 'replace'
          ? { key: row.key.trim(), action: 'replace' as const, value: row.value }
          : { key: row.key.trim(), action: row.action })
      }
      const parsed = applicationSaveSchema.safeParse(candidate)
      if (!parsed.success) { setError('请检查应用标识、名称、启动命令、环境变量名称及检查参数。'); return }
      if (draft.kind === 'npm-script' && !scripts.includes(draft.script)) { setError('请选择工作目录中实际存在的 npm 脚本。'); return }
      const keys = candidate.overrides.map((row) => row.key.toUpperCase())
      if (new Set(keys).size !== keys.length) { setError('环境覆盖变量名称不能重复。'); return }
      input = parsed.data
    } catch (caught) { setError(caught instanceof Error ? caught.message : '配置格式不正确。'); return }
    onSavingChange(action)
    setError(null)
    const result = await saveApplication(input, generation)
    if (!current()) return
    onSavingChange(null)
    if (!result.ok) setError(result.error)
    else onSaved(result.app, action === 'run')
  }

  const updateOverride = (index: number, patch: Partial<OverrideDraft>): void => {
    set('overrides', draft.overrides.map((row, rowIndex) => rowIndex === index ? { ...row, ...patch } : row))
  }

  return (
    <div className="my-application-dialog my-run-configuration-editor">
      <form className="my-application-form my-scrollbar" onSubmit={(event) => { event.preventDefault(); void save('save') }}
        ref={(node) => { node?.toggleAttribute('inert', Boolean(saving)) }}>
        <div className="my-application-form-grid">
          <Field label="名称"><input aria-label="应用名称" className="my-input w-full" value={draft.name} maxLength={120} onChange={(event) => set('name', event.target.value)} autoComplete="off" /></Field>
          <Field label="应用标识"><input aria-label="应用标识" className="my-input w-full font-mono" value={draft.id} disabled={Boolean(definition)} maxLength={80} onChange={(event) => set('id', event.target.value)} autoComplete="off" /></Field>
        </div>
        <Field label="工作目录">
          <span className="flex min-w-0 gap-2"><input aria-label="工作目录" className="my-input min-w-0 flex-1 font-mono" value={draft.cwd} onChange={(event) => set('cwd', event.target.value)} autoComplete="off" /><Button variant="outline" onClick={() => void chooseDirectory()} disabled={picking} aria-busy={picking} aria-label="选择工作目录">{picking ? <Loader2 size={15} className="my-application-spin motion-safe:animate-spin" /> : <FolderOpen size={15} />}</Button></span>
        </Field>
        <Field label="副本使用方式"><Select ariaLabel="副本使用方式" value={draft.workcopyAccess} onChange={value => set('workcopyAccess', value)} className="w-full" options={[{ value: 'writer', label: '可能写入源码或配置' }, { value: 'consumer', label: '只读消费源码' }]} /></Field>
        <Field label="启动方式"><Select ariaLabel="启动方式" value={draft.kind} onChange={(value) => set('kind', value)} className="w-full" options={[{ value: 'argv', label: '程序与参数' }, { value: 'script', label: 'Shell 命令' }, { value: 'npm-script', label: 'npm 脚本' }]} /></Field>
        {draft.kind === 'argv' && <>
          <Field label="可执行程序"><input aria-label="可执行程序" className="my-input w-full font-mono" value={draft.executable} onChange={(event) => set('executable', event.target.value)} autoComplete="off" /></Field>
          <Field label="参数（每行一个）"><textarea aria-label="启动参数" className="my-input w-full font-mono" rows={3} value={draft.args} placeholder={'-jar\napp.jar'} onChange={(event) => set('args', event.target.value)} spellCheck={false} /></Field>
        </>}
        {draft.kind === 'script' && <Field label="Shell 命令"><textarea aria-label="Shell 命令" className="my-input w-full font-mono" rows={3} value={draft.command} onChange={(event) => set('command', event.target.value)} spellCheck={false} /></Field>}
        {draft.kind === 'npm-script' && (
          <div className="my-application-field">
            <span className="my-item-title">npm 脚本</span>
            {scriptError ? (
              <div role="alert" className="my-application-message text-my-danger-text">
                <span className="min-w-0 flex-1">{scriptError}</span>
                <Button size="sm" variant="ghost" onClick={() => setScriptRetry((attempt) => attempt + 1)}>重试</Button>
              </div>
            ) : (
              <Select ariaLabel="npm 脚本" value={draft.script}
                onChange={(value) => {
                  set('script', value)
                  if (!draft.name) set('name', value)
                  if (!draft.id) set('id', value.replace(/[^a-zA-Z0-9._-]/g, '-'))
                }}
                options={scripts.map((script) => ({ value: script, label: script }))}
                disabled={scriptsLoading || scripts.length === 0}
                placeholder={scriptsLoading ? '正在读取脚本…' : scripts.length === 0 ? '当前目录没有 npm 脚本' : '选择脚本'}
                className="w-full" />
            )}
          </div>
        )}
        <Field label="环境文件（相对工作目录）"><textarea aria-label="环境文件" className="my-input w-full font-mono" rows={2} value={draft.envFiles} placeholder={'.env\n.env.local'} onChange={(event) => set('envFiles', event.target.value)} spellCheck={false} /></Field>
        <div className="my-application-form-grid">
          <Field label="环境"><Select ariaLabel="应用环境" value={draft.environmentSelection} onChange={value => set('environmentSelection', value)} className="w-full" options={[{ value: 'unknown', label: '待核实' }, { value: 'local', label: '本地' }, { value: 'test', label: '测试' }, { value: 'other', label: '其他' }]} /></Field>
          <Field label="依赖环境"><Select ariaLabel="依赖环境" value={draft.dependencyMode} onChange={value => set('dependencyMode', value)} className="w-full" options={[{ value: 'unknown', label: '待核实' }, { value: 'none', label: '无外部依赖' }, { value: 'env-targets', label: '环境变量中的目标 URL' }]} /></Field>
        </div>
        <DisclosureGrid open={draft.dependencyMode === 'env-targets'}>
          <Field label="目标变量名称"><textarea aria-label="环境目标变量名称" className="my-input w-full font-mono" rows={2} value={draft.targetKeys} onChange={event => set('targetKeys', event.target.value)} spellCheck={false} /></Field>
        </DisclosureGrid>
        <Field label="预期端口（每行一个）"><textarea aria-label="预期端口" className="my-input w-full font-mono" rows={2} value={draft.ports} placeholder="8080" onChange={(event) => set('ports', event.target.value)} spellCheck={false} /></Field>
        <button type="button" className="my-control my-button-ghost self-start" aria-expanded={advanced} onClick={() => setAdvanced((value) => !value)}>
          <ChevronRight size={13} className="my-disclosure-chevron" data-open={advanced} aria-hidden="true" />高级配置
        </button>
        <DisclosureGrid open={advanced} animated={draft.overrides.length + 5 <= 40}>
          <div className="space-y-4">
            <Field label="服务就绪检查"><Select ariaLabel="服务就绪检查" value={draft.readiness} onChange={(value) => set('readiness', value)} options={[{ value: 'none', label: '不检查' }, { value: 'tcp', label: 'TCP 端口' }, { value: 'http', label: 'HTTP 地址' }]} className="w-full" /></Field>
            {draft.readiness === 'tcp' && <div className="my-application-form-grid"><Field label="检查地址"><Select ariaLabel="TCP 检查地址" value={draft.host} onChange={(value) => set('host', value)} options={['127.0.0.1', '127.0.0.2', '::1', 'localhost']} className="w-full" /></Field><Field label="检查端口"><input aria-label="TCP 检查端口" className="my-input w-full" inputMode="numeric" value={draft.port} onChange={(event) => set('port', event.target.value)} /></Field></div>}
            {draft.readiness === 'http' && <Field label="HTTP 检查地址"><input aria-label="HTTP 检查地址" className="my-input w-full font-mono" placeholder="http://127.0.0.1:8080/health" value={draft.url} onChange={(event) => set('url', event.target.value)} /></Field>}
            <div className="my-application-form-grid">
              {draft.readiness !== 'none' && <Field label="就绪等待（秒）"><input aria-label="就绪等待秒数" className="my-input w-full" inputMode="decimal" value={draft.timeout} onChange={(event) => set('timeout', event.target.value)} /></Field>}
              <Field label="停止等待（秒）"><input aria-label="停止等待秒数" className="my-input w-full" inputMode="numeric" value={draft.stopTimeout} onChange={(event) => set('stopTimeout', event.target.value)} /></Field>
            </div>
            <section aria-label="环境变量覆盖" className="space-y-2">
              <div className="flex flex-wrap items-center gap-2"><h3 className="flex-1 text-my-sm font-medium text-my-primary">环境变量覆盖</h3><Button size="sm" variant="ghost" onClick={() => set('overrides', [...draft.overrides, { key: '', action: 'replace', value: '', existing: false }])}><Plus size={13} />添加变量</Button></div>
              {draft.overrides.map((row, index) => <div className="my-application-override" key={index}>
                <input aria-label={`变量名称 ${index + 1}`} className="my-input min-w-0 font-mono" value={row.key} disabled={row.existing} onChange={(event) => updateOverride(index, { key: event.target.value })} autoComplete="off" />
                <Select ariaLabel={`变量操作 ${index + 1}`} value={row.action} onChange={(action) => updateOverride(index, { action, value: '' })} size="sm" options={row.existing ? [{ value: 'keep', label: '保留' }, { value: 'replace', label: '替换' }, { value: 'clear', label: '移除' }] : [{ value: 'replace', label: '设置' }]} />
                {row.action === 'replace' && <input aria-label={`变量值 ${index + 1}`} type="password" className="my-input min-w-0 font-mono" value={row.value} onChange={(event) => updateOverride(index, { value: event.target.value })} autoComplete="new-password" placeholder="新值" />}
                {!row.existing && <button type="button" className="my-icon-control" aria-label={`删除变量 ${index + 1}`} onClick={() => set('overrides', draft.overrides.filter((_, rowIndex) => rowIndex !== index))}><Trash2 size={14} /></button>}
              </div>)}
            </section>
          </div>
        </DisclosureGrid>
      </form>
      {error && <p role="alert" className="my-application-message my-stream-reveal my-scrollbar mx-5 mb-2 max-h-24 overflow-auto text-my-danger-text">{error}</p>}
      <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-my-line px-5 py-3">
        <Button variant="ghost" disabled={Boolean(saving)} onClick={onCancel}>取消</Button>
        <Button variant="outline" disabled={saveDisabled || runDisabled} aria-busy={saving === 'run'} onClick={() => void save('run')}>
          {saving === 'run' ? '正在保存…' : '保存并运行'}
        </Button>
        <Button variant="primary" disabled={saveDisabled} className="my-run-config-submit" aria-busy={saving === 'save'} onClick={() => void save('save')}>
          {saving === 'save' ? '保存中' : '保存'}
        </Button>
      </footer>
    </div>
  )
}
