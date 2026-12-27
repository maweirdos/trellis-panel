import { ChevronRight } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { api, hasIpc } from '@/api'
import { confirmDialog } from '@/components/Dialogs'
import { Select } from '@/components/Select'
import { useCrux } from '@/crux/store'
import { Button, Checkbox, DisclosureGrid, Modal, ShimmerText } from '@/my/ui'
import { useApp } from '@/store'
import { useInteractionSignal } from '@/utils/interaction-scope'
import type { ImportAsset, ImportPurpose } from '@shared/team-import'
import type { MigrationRequest, MigrationStatus, MigrationView } from '@shared/trellis-migration'
import { PreferenceRow } from '@workspace/controls/PreferenceSection'

const labels = {
  importing: '导入待继续', imported: '已导入', reviewed: '等待确认切换', applying: '切换待核对',
  active: '已启用 Crux 工作流', 'rolling-back': '回退待核对', 'rolled-back': '已恢复原工程入口'
}
const purposes: Record<ImportPurpose, string> = {
  'product-requirement': '产品需求', 'developer-prd': '开发说明', design: '设计', implementation: '实施计划',
  spec: '规范', workflow: '工作流', agent: '角色', skill: '技能', hook: '脚本或 Hook',
  'root-instruction': '工程说明', context: '节点材料', 'task-metadata': '任务摘要', unresolved: '待选用途', other: '其他材料'
}
const blockers: Record<string, string> = {
  CONTEXT_RESOLUTION_REQUIRED: '缺少可读取的节点材料', CONTEXT_INVALID: '节点材料格式错误', TASK_METADATA_MISSING: '缺少任务信息',
  TASK_METADATA_INVALID: '任务信息无法读取', TASK_IDENTITY_AMBIGUOUS: '原编号重复', NATIVE_METADATA_UNAVAILABLE: '原执行记录无法核实',
  TEMPLATE_CONTENT_CHANGED: '模板已被修改', LINK_EXCLUDED: '已跳过链接', INVENTORY_LIMIT: '清单超过读取限额',
  SOURCE_UNREADABLE: '来源不可读', TEMPLATE_BASELINE_UNAVAILABLE: '缺少可核对的模板版本',
  IMPORT_FILE_LIMIT: '单份超过 1 MiB，请按上方路径在原工程中查看，拆分后可重新导入',
  IMPORT_SOURCE_CHANGED: '来源已变更，请重新选择原工程', SOURCE_BODY_MISSING: '缺少正文，请核对原文件'
}
const contextAvailability = { available: '可用', missing: '缺少文件', external: '工程外或私有来源', invalid: '引用格式无效' }
const visibleLimit = 40
const eligible = (asset: ImportAsset): boolean => asset.sharing === 'review-required' && asset.byteLength > 0

export function TrellisMigrationSettings(): JSX.Element | null {
  const bridge = hasIpc && Object.hasOwn(api, 'trellisMigration') ? api.trellisMigration : undefined
  const [view, setView] = useState<MigrationView>()
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [opened, setOpened] = useState(false)
  const generation = useRef(0), running = useRef(false)
  const signal = useInteractionSignal()
  useEffect(() => {
    if (!bridge || !view) return
    const off = api?.crux?.onWorkspaceChanged?.(context => {
      if (context.key === view.workspaceKey && context.epoch === view.epoch && context.state !== 'access-revoked' &&
        context.authorizationRevision === view.authorizationRevision) {
        if (context.state !== 'connected' || context.revision <= view.revision || running.current) return
        const ticket = ++generation.current
        setView(previous => previous && { ...previous, revision: context.revision, document: undefined, status: undefined,
          spaces: [], members: [], targets: [], namespaces: [], aliases: [] })
        void bridge.run({ action: 'refresh', previewId: view.preview.previewId }).then(reply => {
          if (ticket !== generation.current) return
          if (reply.ok && reply.value) setView(reply.value)
          else { setView(undefined); setOpened(false); setError('当前空间已变化，请重新选择原工程。') }
        }).catch(() => {
          if (ticket === generation.current) { setView(undefined); setOpened(false); setError('无法核对当前空间。') }
        })
        return
      }
      generation.current++
      setView(undefined)
      setOpened(false)
      setError('工作区已切换，请重新选择原工程。')
    })
    return () => { off?.() }
  }, [bridge, view])
  useEffect(() => () => { generation.current++ }, [])
  if (!bridge) return null
  const run = async (request: MigrationRequest): Promise<void> => {
    if (running.current) return
    const ticket = ++generation.current
    running.current = true
    setBusy(true)
    setError('')
    try {
      const reply = await bridge.run(request)
      if (ticket !== generation.current) return
      if (!reply.ok) {
        setError(reply.error)
        if (view?.spaceId && !['choose', 'destination'].includes(request.action)) {
          const latest = await bridge.run({ action: 'refresh', previewId: view.preview.previewId })
          if (ticket === generation.current && latest.ok && latest.value) setView(latest.value)
          else if (ticket === generation.current) { setView(undefined); setOpened(false) }
        }
        return
      }
      if (!reply.value) return
      setView(reply.value)
      setOpened(true)
      if (request.action === 'import' || request.action === 'resume') void useCrux.getState().bootstrap()
    } catch {
      if (ticket === generation.current) setError('迁移记录暂时无法读取，请回到原工程核对。')
    } finally { running.current = false; setBusy(false) }
  }
  return <>
    <PreferenceRow label="迁移 Trellis 工程" hint={error && !opened ? <span role="alert">{error}</span> : undefined}>
      <Button size="sm" variant="outline" disabled={busy} aria-busy={busy} onClick={() => view ? setOpened(true) : void run({ action: 'choose' })}>
        <ShimmerText active={busy}>{busy ? '正在核对' : view ? '继续核对' : '选择工程'}</ShimmerText>
      </Button>
    </PreferenceRow>
    <Modal open={opened && Boolean(view)} width={760} placement="center" ariaLabel="迁移 Trellis 工程" onClose={() => { setOpened(false); if (view) setView({ ...view, document: undefined }) }}>
      {view && <MigrationReview key={`${view.preview.previewId}:${view.spaceId}`} view={view} busy={busy} error={error}
        close={() => setOpened(false)} closeDocument={() => setView({ ...view, document: undefined })} run={run} signal={signal} />}
    </Modal>
  </>
}

function MigrationGroup({ title, count, defaultOpen = false, children }: {
  title: ReactNode
  count: number
  defaultOpen?: boolean
  children: ReactNode
}): JSX.Element {
  const [open, setOpen] = useState(defaultOpen)
  return <div>
    <button type="button" className="inline-flex items-center gap-1 text-left tabular-nums transition-colors hover:text-my-primary"
      aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <ChevronRight size={13} className="my-disclosure-chevron" data-open={open} aria-hidden="true" />
      {title}
    </button>
    <DisclosureGrid open={open} animated={count <= 40}>{children}</DisclosureGrid>
  </div>
}

function MigrationReview({ view, busy, error, run, close, closeDocument, signal }: {
  view: MigrationView; busy: boolean; error: string; run(input: MigrationRequest): Promise<void>
  close(): void; closeDocument(): void; signal: ReturnType<typeof useInteractionSignal>
}): JSX.Element {
  const { preview, status } = view
  const { previewId } = preview
  const personal = view.workspaceKey === 'local'
  const [namespaceId, setNamespace] = useState(status?.namespaceId ?? '')
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [purpose, setPurpose] = useState<Record<string, ImportPurpose>>({})
  const [people, setPeople] = useState(new Map<string, string>())
  const [links, setLinks] = useState<Record<string, string>>({})
  const [confirmedAliases, setConfirmedAliases] = useState(new Set<string>())
  const [filter, setFilter] = useState('')
  const [limit, setLimit] = useState(visibleLimit)
  const [another, setAnother] = useState(false)
  const [taskError, setTaskError] = useState('')
  const documentTrigger = useRef<HTMLButtonElement | null>(null)
  const documentText = useRef<HTMLPreElement>(null)
  useLayoutEffect(() => {
    if (view.document && !signal?.aborted) documentText.current?.focus({ preventScroll: true })
  }, [view.document, signal])
  const returnToReview = (): void => {
    closeDocument()
    const trigger = documentTrigger.current
    queueMicrotask(() => {
      if (!signal?.aborted && trigger?.isConnected) trigger.focus({ preventScroll: true })
    })
  }
  const sourceAuthors = [...new Set(preview.tasks.flatMap(item => item.authors))]
  const selectedAssets = preview.assets.filter(asset => selected.has(asset.itemKey))
  const selectedKeys = new Set(selectedAssets.map(asset => asset.sourceTaskKey))
  const moved = view.aliases.filter(alias => selectedKeys.has(alias.sourceTaskKey))
  const unresolved = selectedAssets.filter(item => item.purpose === 'unresolved' && !purpose[item.itemKey])
  const selectedSpace = view.spaces.find(item => item.id === view.spaceId)
  const issues = preview.blockers.filter(item => !['DOCUMENT_PURPOSE_REQUIRED', 'BEHAVIOR_CONVERSION_REQUIRED', 'NATIVE_OWNER_UNVERIFIED', 'ACTIVATION_NOT_IMPLEMENTED'].includes(item.code))
  const unsupported = view.conversions.filter(item => !item.supported)
  const showChoices = !status || another
  const chooseNamespace = !personal && !status?.namespaceId && view.namespaces.length > 0
  const assets = preview.assets.filter(asset => asset.relativePath.toLowerCase().includes(filter.trim().toLowerCase()))
  const byKey = new Map(view.conversions.map(item => [item.itemKey, item]))
  const mark = (entries: ImportAsset[], value: boolean): void => setSelected(previous => {
    const next = new Set(previous)
    for (const entry of entries) if (eligible(entry)) {
      if (value) next.add(entry.itemKey)
      else next.delete(entry.itemKey)
    }
    return next
  })
  const submit = async (): Promise<void> => {
    if (!selectedSpace) return
    const accepted = await confirmDialog({
      title: personal ? '导入到个人工作区？' : '把选中的内容共享给团队？',
      message: `目标为${view.destination}的「${selectedSpace.name}」。共 ${selectedAssets.length} 项，包含选中的原文和所关联任务的摘要、历史作者及来源位置。${personal ? '新任务进入待分拣。' : '当前空间有权限的成员能读取这些材料。导入后仍需审批和采用。'}`,
      confirmText: personal ? '导入到本机' : '确认共享并导入'
    }, signal)
    if (!accepted || signal?.aborted) return
    await run({ action: 'import', previewId, selection: {
      spaceId: view.spaceId, namespaceId: status?.namespaceId ?? (namespaceId === 'new' ? undefined : namespaceId || undefined),
      authors: sourceAuthors.map(sourceAuthor => ({ sourceAuthor, accountId: people.get(sourceAuthor) || null })),
      links: preview.tasks.filter(task => selectedKeys.has(task.sourceTaskKey)).flatMap(({ sourceTaskKey }) => {
        const task = view.targets.find(item => item.task.taskId === links[sourceTaskKey])?.task
        const aliasFrom = moved.find(alias => alias.sourceTaskKey === sourceTaskKey)?.from
        return task || aliasFrom ? [{ sourceTaskKey, task, aliasFrom }] : []
      }),
      selections: selectedAssets.map(asset => ({ itemKey: asset.itemKey, expectedSourceDigest: asset.sourceDigest,
        purpose: purpose[asset.itemKey] ?? asset.purpose, reviewedForSharing: true, includeOpaqueTaskFields: false }))
    } })
    setAnother(false)
  }
  const control = async (item: MigrationStatus, action: 'apply' | 'recover' | 'inspect' | 'rollback'): Promise<void> => {
    const { operationId, previewDigest } = item
    if (!operationId || !previewDigest) return
    if (action === 'apply' || action === 'rollback') {
      const cancelPreview = item.phase === 'reviewed'
      const accepted = await confirmDialog({
        title: action === 'apply' ? '切换整份工程？' : cancelPreview ? '结束这次切换预览？' : '暂停新执行并恢复旧入口？',
        message: `「${view.name}」的 ${item.tasks.length} 项任务共用这些入口。${action === 'apply' ? '将按预览备份并更改工程文件，启用 Crux 工作流。' : cancelPreview ? '保留原工程入口和已导入内容。' : '只恢复仍与安装记录一致的文件。后续修改和团队任务会保留。'}`,
        confirmText: action === 'apply' ? '切换整份工程' : cancelPreview ? '结束预览' : '确认回退'
      }, signal)
      if (!accepted || signal?.aborted) return
    }
    await run(action === 'apply' ? { action, previewId, operationId, previewDigest } : { action, previewId, operationId })
  }
  const openTask = async ({ taskId, taskCreatedAt }: MigrationStatus['tasks'][number]): Promise<void> => {
    setTaskError('')
    await useCrux.getState().bootstrap()
    if (signal?.aborted) return
    const state = useCrux.getState()
    const context = state.workspaceContext
    if (context.key !== view.workspaceKey || context.epoch !== view.epoch || context.authorizationRevision !== view.authorizationRevision ||
      context.state === 'access-revoked' || state.loadError || !state.snapshot?.tasks.some(task =>
        task.id === taskId && task.createdAt === taskCreatedAt && task.spaceId === view.spaceId)) {
      setTaskError('原任务或访问权限已变化，请重新核对迁移记录。')
      return
    }
    state.setCurrentSpace(view.spaceId)
    state.setModule('tasks')
    state.openTask(taskId)
    close()
    useApp.getState().setPage('crux')
  }
  return <>
  {view.document && <div className="my-subview-stage flex max-h-[80vh] flex-col gap-3 p-5">
    <h2 className="my-item-title break-all">{view.document.relativePath}</h2>
    <pre ref={documentText} tabIndex={0} className="my-scrollbar min-h-0 overflow-auto overscroll-contain whitespace-pre-wrap break-all text-my-sm">{view.document.text}</pre>
    <div className="flex justify-end"><Button size="sm" onClick={returnToReview}>返回迁移</Button></div>
  </div>}
  <div className={view.document ? 'hidden' : 'flex max-h-[80vh] flex-col'}>
    <header className="space-y-1 border-b border-my-line px-5 py-4">
      <h2 className="break-words text-my-lg font-medium">迁移 {view.name}</h2>
      <p className="my-item-description">{preview.tasks.length} 项任务 · {preview.assets.length} 份文件 · {view.conversions.length} 个工程入口及配置</p>
      {showChoices && <p className="my-item-description">历史审批仅作参考。新任务进入待分拣，脚本只作为来源保存。</p>}
    </header>
    <div className="my-scrollbar min-h-0 space-y-4 overflow-y-auto overscroll-contain p-5 text-my-sm text-my-secondary">
      <div className="flex flex-wrap items-center gap-2">
        <span>{view.destination}</span>
        {view.spaces.length ? <Select ariaLabel="迁移到空间" value={view.spaceId} options={view.spaces.map(item => ({ value: item.id, label: item.name }))}
          disabled={busy} onChange={spaceId => void run({ action: 'destination', previewId, spaceId })} /> : <p>请先在目标工作区创建或加入空间。</p>}
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => void run({ action: 'choose' })}>换工程</Button>
      </div>
      {status && !showChoices && <>
        <p role="status" className="my-item-title">{labels[status.phase]} · {status.completed} / {status.total}</p>
        {['reviewed', 'active', 'rolled-back'].includes(status.phase) && status.files?.some(file => file.targetPath === '.codex/hooks.json') &&
          <p className="my-item-description">项目 Hook 变更后，请在 Codex 中核对并信任当前命令。仅信任工程目录时，任务上下文可能无法送达。</p>}
        {status.phase === 'active' && status.files?.some(file => file.targetPath === '.crux/workflow/v1/provider-hook.py') &&
          <p className="my-item-description">在外部编辑器中重新打开工程，关联原任务与本次执行。首次关联前仅显示连接指引。</p>}
        {status.tasks.length > 0 && <MigrationGroup title={`已关联任务 · ${status.tasks.length} 项`} count={status.tasks.length}>
          {taskError && <p role="alert" className="collab-inline-error">{taskError}</p>}
          {status.tasks.slice(0, limit).map(item => <div key={item.sourceTaskKey} className="flex flex-wrap items-center justify-between gap-2 py-1">
            <span className="min-w-0 break-all">{item.title}</span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void openTask(item)}>打开任务</Button>
          </div>)}
          {status.tasks.length > limit && <Button size="sm" variant="ghost" onClick={() => setLimit(value => value + visibleLimit)}>更多任务</Button>}
        </MigrationGroup>}
        {status.files && <MigrationGroup key={status.phase} defaultOpen={status.phase === 'reviewed'}
          title={`工程文件变化 · ${status.files.length} 项`} count={status.files.length}>
          {status.files.map(file => <p key={file.targetPath} className="break-all py-1">{!file.beforeDigest ? '新增' : !file.afterDigest ? '备份后停用' : '备份后更新'} · {file.targetPath}</p>)}
        </MigrationGroup>}
        {!!status.documents.length && <MigrationGroup title={`导入原文 · ${status.documents.length} 项`} count={status.documents.length}>
          {status.documents.slice(0, limit).map(item => <div className="flex items-center justify-between gap-2 py-1" key={item.itemKey}>
            <span className="min-w-0 break-all">{item.relativePath}</span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={event => {
              documentTrigger.current = event.currentTarget
              void run({ action: 'read', previewId, importId: status.importId, itemKey: item.itemKey })
            }}>查看</Button>
          </div>)}
          {status.documents.length > limit && <Button size="sm" variant="ghost" onClick={() => setLimit(value => value + visibleLimit)}>更多原文</Button>}
        </MigrationGroup>}
        {status.issues.slice(0, limit).map((issue, index) => <p key={index} className="break-all text-my-warning-text">{issue}</p>)}
        {status.issues.length > limit && <Button size="sm" variant="ghost" onClick={() => setLimit(value => value + visibleLimit)}>更多待核对项</Button>}
        {['imported', 'rolled-back'].includes(status.phase) && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setAnother(true)}>重新选择导入内容</Button>}
      </>}
      {preview.owners.length > 0 && <p className="text-my-warning-text">有 {preview.owners.length} 条旧会话记录待核对，确认已退出后才能切换。</p>}
      {unsupported.length > 0 && (showChoices || status?.phase === 'imported') && <MigrationGroup count={unsupported.length}
        title={<span className="text-my-warning-text">暂不能接管的入口与配置 · {unsupported.length} 项</span>}>
        {unsupported.slice(0, limit).map(item => <p key={item.itemKey} className="break-all py-1">
          {preview.assets.find(asset => asset.itemKey === item.itemKey)?.relativePath} · {item.action}
        </p>)}
        {unsupported.length > limit && <Button size="sm" variant="ghost" onClick={() => setLimit(value => value + visibleLimit)}>更多入口</Button>}
      </MigrationGroup>}
      {!!issues.length && <MigrationGroup count={issues.length}
        title={<span className="text-my-warning-text">需要核对的来源 · {issues.length} 项</span>}>
        {issues.slice(0, limit).map((item, index) => <p key={index} className="break-all py-1">{item.relativePath} · {blockers[item.code] ?? item.detail}</p>)}
        {issues.length > limit && <Button size="sm" variant="ghost" onClick={() => setLimit(value => value + visibleLimit)}>更多来源</Button>}
      </MigrationGroup>}
      {!!preview.context.length && <MigrationGroup title={`节点材料与引用顺序 · ${preview.context.length} 项`} count={preview.context.length}>
        {preview.context.slice(0, limit).map((ref, index) => <div key={index} className="break-all py-1">
          <p>{preview.assets.find(asset => asset.itemKey === ref.assetKey)?.relativePath} · {ref.stage} · 第 {ref.order + 1} 行 · {contextAvailability[ref.availability]}</p>
          <p className="my-item-description">{ref.relativePath} {ref.reason}</p>
        </div>)}
        {preview.context.length > limit && <Button size="sm" variant="ghost" onClick={() => setLimit(value => value + visibleLimit)}>更多引用</Button>}
      </MigrationGroup>}
      {showChoices && <>
        {chooseNamespace && <Select ariaLabel="历史来源" value={namespaceId} disabled={busy} onChange={value => {
          setNamespace(value)
          setConfirmedAliases(new Set())
          void run({ action: 'source', previewId, namespaceId: value && value !== 'new' ? value : undefined })
        }}
          options={[{ value: '', label: '选择原来源以沿用任务映射' }, ...view.namespaces.map(item => ({ value: item.id, label: item.label })), { value: 'new', label: '作为独立新来源导入' }]} />}
        {moved.map(alias => <div key={alias.sourceTaskKey} className="flex items-center gap-2">
          <Checkbox ariaLabel={`确认移动 ${alias.title}`} checked={confirmedAliases.has(alias.sourceTaskKey)} disabled={busy} onChange={checked => {
            const next = new Set(confirmedAliases)
            if (checked) next.add(alias.sourceTaskKey)
            else next.delete(alias.sourceTaskKey)
            setConfirmedAliases(next)
          }} />
          <span className="break-all">确认「{alias.title}」从 {alias.from} 移至 {alias.to}，沿用原任务。</span>
        </div>)}
        {!personal && !!sourceAuthors.length && <MigrationGroup title={`核对历史作者 · ${sourceAuthors.length} 人`} count={sourceAuthors.length}>
          {sourceAuthors.map(name => <div className="flex flex-wrap items-center justify-between gap-2 py-1" key={name}>
            <span className="break-all">{name}</span><Select ariaLabel={`映射 ${name}`} value={people.get(name) ?? ''} disabled={busy}
              onChange={value => setPeople(previous => new Map(previous).set(name, value))}
              options={[{ value: '', label: '暂不映射' }, ...view.members.map(member => ({ value: member.id, label: member.name }))]} />
          </div>)}
        </MigrationGroup>}
        <div className="flex flex-wrap items-center gap-2">
          <input className="my-input min-w-0 flex-1" aria-label="筛选来源文件" placeholder="查找文件或目录" value={filter}
            onChange={event => { setFilter(event.target.value); setLimit(visibleLimit) }} />
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => mark(assets.filter(item => ['task', 'material', 'spec', 'context'].includes(item.kind)), true)}>选中筛出的任务和材料</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => mark(assets, true)}>全选可导入项</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => mark(assets, false)}>清除选择</Button>
        </div>
        {selected.size > preview.limits.selections && <p role="alert" className="text-my-warning-text">每次最多选择 {preview.limits.selections} 项，请缩小筛选范围后分批导入。</p>}
        {!!unresolved.length && <div className="flex flex-wrap items-center gap-2"><span>已选 {unresolved.length} 份 PRD 需要指定用途</span>
          {(['product-requirement', 'developer-prd'] as const).map(value => <Button key={value} size="sm" variant="outline" disabled={busy}
            onClick={() => setPurpose(previous => ({ ...previous, ...Object.fromEntries(unresolved.map(item => [item.itemKey, value])) }))}>全部作为{purposes[value]}</Button>)}
        </div>}
        <div className="divide-y divide-my-line">{assets.slice(0, limit).map(asset => {
          const source = asset.kind === 'task' && preview.tasks.find(item => item.sourceTaskKey === asset.sourceTaskKey)
          const conversion = byKey.get(asset.itemKey)
          return <div className="flex flex-wrap items-center gap-2 py-2" key={asset.relativePath}>
            <Checkbox ariaLabel={asset.relativePath} disabled={busy || !eligible(asset)} checked={selected.has(asset.itemKey)} onChange={value => mark([asset], value)} />
            <div className="min-w-0 flex-1 basis-60">
              <p className="my-item-title break-all">{source ? source.title : asset.relativePath}</p>
              <p className="my-item-description break-all">{source ? `${source.location} · ${source.archived ? '已归档' : source.localStatus ?? '历史状态未知'}` : conversion?.action ?? purposes[asset.purpose]}{!asset.byteLength && ' · 缺少正文'}{asset.sharing === 'metadata-only' && ' · 仅限本机'}</p>
            </div>
            {eligible(asset) && <Button size="sm" variant="ghost" disabled={busy} onClick={event => {
              documentTrigger.current = event.currentTarget
              void run({ action: 'read', previewId, itemKey: asset.itemKey })
            }}>{source ? '查看摘要' : '查看原文'}</Button>}
            {asset.purpose === 'unresolved' && <Select ariaLabel={`用途 ${asset.relativePath}`} disabled={busy} value={purpose[asset.itemKey] ?? 'unresolved'}
              onChange={value => setPurpose(previous => ({ ...previous, [asset.itemKey]: value as ImportPurpose }))}
              options={['unresolved', 'product-requirement', 'developer-prd'].map(value => ({ value, label: purposes[value as ImportPurpose] }))} />}
            {source && !!view.targets.length && <Select ariaLabel={`关联 ${source.title}`} disabled={busy} value={links[source.sourceTaskKey] ?? ''}
              onChange={value => setLinks(previous => ({ ...previous, [source.sourceTaskKey]: value }))}
              options={[{ value: '', label: '沿用映射或新建任务' }, ...view.targets.map(item => ({ value: item.task.taskId, label: item.title }))]} />}
          </div>
        })}</div>
        {assets.length > limit && <Button variant="ghost" size="sm" onClick={() => setLimit(value => value + visibleLimit)}>继续显示其余 {assets.length - limit} 项</Button>}
      </>}
    </div>
    {error && <p role="alert" className="max-h-28 overflow-auto break-all px-5 py-2 text-my-sm text-my-danger-text">{error}</p>}
    <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-my-line px-5 py-3">
      {busy && <span role="status" className="my-item-description">正在核对原操作…</span>}
      {status?.operationId && !showChoices && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void control(status, 'inspect')}>核对状态</Button>}
      {status && ['active', 'applying'].includes(status.phase) && <Button size="sm" variant="danger" disabled={busy} onClick={() => void control(status, 'rollback')}>回退工程入口</Button>}
      {status?.phase === 'reviewed' && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void control(status, 'rollback')}>取消预览</Button>}
      <Button size="sm" variant="ghost" onClick={close}>关闭</Button>
      {showChoices ? <Button size="sm" variant="primary" disabled={busy || !selectedSpace || !selected.size || unresolved.length > 0 || selected.size > preview.limits.selections || (chooseNamespace && !namespaceId) || moved.some(alias => !confirmedAliases.has(alias.sourceTaskKey))}
        onClick={() => void submit()}>导入已选 {selected.size} 项</Button> : status && <>
        {status.phase === 'importing' && <Button size="sm" variant="primary" disabled={busy} onClick={() => void run({ action: 'resume', previewId, importId: status.importId })}>核对并继续导入</Button>}
        {!personal && status.phase === 'imported' && <Button size="sm" variant="primary" disabled={busy || !!status.issues.length} onClick={() => void run({ action: 'review', previewId, importId: status.importId })}>预览整份工程切换</Button>}
        {status.phase === 'reviewed' && <Button size="sm" variant="primary" disabled={busy} onClick={() => void control(status, 'apply')}>启用 Crux 工作流</Button>}
        {['applying', 'rolling-back'].includes(status.phase) && <Button size="sm" variant="primary" disabled={busy} onClick={() => void control(status, 'recover')}>核对并恢复原操作</Button>}
      </>}
    </footer>
  </div>
  </>
}
