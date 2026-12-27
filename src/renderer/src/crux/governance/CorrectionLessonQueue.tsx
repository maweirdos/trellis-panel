import { StickyNote } from 'lucide-react'
import { useEffect, useRef, useState, type JSX } from 'react'
import { api as desktopApi } from '@/api'
import { Field, Select, textareaClass } from '@/crux/ui'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { Button, LoadingState, Modal, ModalPresence, SummaryDisclosure } from '@/my/ui'
import { useInteractionGuard } from '@/utils/interaction-scope'
import type { DesktopTeamGovernanceApi, GovernancePackage } from '@shared/team-governance'
import type { LessonCommand, LessonRecord } from '@shared/team-lessons'
import { GovernanceActivity, GovernanceRecovery, useGovernanceCommands } from './governance-state'

type QueueProps = { api: DesktopTeamGovernanceApi; workspaceKey: string; spaceId: string; spaceName?: string; actorId: string; canManage: boolean;
  keyword?: string; refreshRevision?: number; onPublished?(): void; onVisibleChange?(visible: boolean): void }
type ReadState = { lessons: LessonRecord[]; packages: GovernancePackage[]; epoch: string; cursor?: string }

export function CorrectionLessonQueue(props: QueueProps): JSX.Element | null {
  return <LessonQueue key={JSON.stringify([props.workspaceKey, props.spaceId, props.actorId])} {...props} />
}

function LessonQueue({ api, workspaceKey, spaceId, spaceName, actorId, canManage, keyword = '', refreshRevision = 0, onPublished, onVisibleChange }: QueueProps): JSX.Element | null {
  const [state, setState] = useState<ReadState | null>(null), [error, setError] = useState(''), [loading, setLoading] = useState(true)
  const [request, setRequest] = useState<{ revision: number; cursor?: string }>({ revision: 0 })
  const [selection, setSelection] = useState<string | null>(null)
  const onVisible = useRef(onVisibleChange); onVisible.current = onVisibleChange
  const guard = useInteractionGuard()
  const scope = { workspaceKey, spaceId }
  const reload = (): void => setRequest(previous => ({ revision: previous.revision + 1 }))
  const commands = useGovernanceCommands(api, { ...scope, lane: 'lessons' }, reload)
  useEffect(() => {
    if (selection || commands.busy) return
    const refresh = (): void => { if (guard()) reload() }
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [commands.busy, guard, selection])
  useEffect(() => {
    let current = true
    setLoading(true); setError('')
    const load = async (): Promise<void> => {
      const reply = await api.lessons({ ...scope, status: 'submitted', limit: 25, ...(request.cursor ? { cursor: request.cursor } : {}) })
      if (!current || !guard()) return
      if (!reply.ok) throw Error(reply.error)
      if (!request.cursor && !reply.value.page.items.length && !reply.value.page.nextCursor) {
        setState({ lessons: [], packages: [], epoch: reply.value.epoch })
        return
      }
      let cursor: string | undefined
      const packages: GovernancePackage[] = []
      do {
        const page = await api.list({ ...scope, limit: 50, ...(cursor ? { cursor } : {}) })
        if (!current || !guard()) return
        if (!page.ok) throw Error(page.error)
        if (page.value.epoch !== reply.value.epoch) throw Error('空间版本已变化，请重新读取便签。')
        packages.push(...page.value.page.items.filter(pkg => pkg.kind === 'rule'))
        const next = page.value.page.nextCursor ?? undefined
        if (next && next === cursor) throw Error('空间规则暂不可继续读取。')
        cursor = next
      } while (cursor)
      if (!current || !guard()) return
      const readable = reply.value.page.items.filter(lesson => canManage || packages.some(pkg => lesson.target
        ? pkg.packageId === lesson.target.packageId && (pkg.approverIds.includes(actorId) || pkg.maintainerIds.includes(actorId))
        : pkg.maintainerIds.includes(actorId)))
      setState(prior => ({ packages, epoch: reply.value.epoch, cursor: reply.value.page.nextCursor ?? undefined,
        lessons: request.cursor && prior?.epoch === reply.value.epoch
          ? [...prior.lessons, ...readable.filter(item => !prior.lessons.some(old => old.lessonId === item.lessonId))] : readable }))
    }
    void load().catch(cause => { if (current && guard()) { setState(null); setError(cause instanceof Error ? cause.message : '纠偏便签暂不可读取。') } })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [api, workspaceKey, spaceId, actorId, canManage, request, guard, refreshRevision])
  const selected = state?.lessons.find(lesson => lesson.lessonId === selection)
  const query = keyword.trim().toLowerCase()
  const visible = state?.lessons.filter(item => !query || [item.title, item.source.task.taskId].some(value => value.toLowerCase().includes(query))) ?? []
  const hasContent = Boolean(visible.length || state?.cursor || error || commands.pending.length || commands.error || commands.pendingError)
  useEffect(() => {
    if (!selected && selection) setSelection(null)
  }, [selected, selection])
  useEffect(() => {
    onVisible.current?.(hasContent)
    return () => onVisible.current?.(false)
  }, [hasContent])
  return <>
    {hasContent && <section aria-label="待审批便签" className="min-w-0 space-y-2">
      <h4 className="text-my-sm font-medium text-my-primary">待审批便签{spaceName ? ` · ${spaceName}` : ''}</h4>
      {error && <FeedbackNotice variant="bar-compact" title="便签读取失败" description={error}
        actions={<Button size="sm" onClick={reload}>重读便签</Button>} />}
      {visible.map(item => <div key={item.lessonId} className="flex min-w-0 flex-wrap items-center gap-2 rounded-my-base border border-my-line p-2">
        <StickyNote size={15} className="shrink-0 text-my-icon-secondary" />
        <div className="min-w-0 flex-1"><p className="my-item-title break-words">{item.title}</p><p className="my-item-description break-words">{item.source.task.taskId} · 第 {item.source.attempt} 次尝试</p></div>
        <Button size="sm" variant="ghost" onClick={() => { if (guard()) setSelection(item.lessonId) }}>审阅便签</Button>
      </div>)}
      {state?.cursor && <Button size="sm" variant="ghost" disabled={loading} onClick={() => setRequest(previous => ({ revision: previous.revision + 1, cursor: state.cursor }))}>更多便签</Button>}
      {!selected && <GovernanceRecovery commands={commands} />}
    </section>}
    <ModalPresence value={selected && state ? { lesson: selected, state } : null}>{({ lesson, state: original }) =>
      state && <ReviewLesson key={`${lesson.lessonId}:${lesson.revision}`} lesson={lesson} state={original} api={api}
      scope={scope} actorId={actorId} canManage={canManage} commands={commands} loading={loading} reload={reload} close={() => setSelection(null)}
      onPublished={onPublished} />}</ModalPresence>
  </>
}

function ReviewLesson({ lesson, state, api, scope, actorId, canManage, commands, loading, reload, close, onPublished }: {
  lesson: LessonRecord; state: ReadState; api: DesktopTeamGovernanceApi; scope: { workspaceKey: string; spaceId: string }; actorId: string; canManage: boolean
  commands: ReturnType<typeof useGovernanceCommands<'lessons'>>
  loading: boolean
  reload(): void; close(): void; onPublished?(): void
}): JSX.Element {
  const rules = state.packages.filter(pkg => pkg.maintainerIds.includes(actorId) || pkg.approverIds.includes(actorId) || canManage)
  const [selected, setSelected] = useState(lesson.target?.packageId ?? (canManage ? '' : rules[0]?.packageId ?? ''))
  const target = rules.find(pkg => pkg.packageId === selected)
  const [base, setBase] = useState<{ revision: number; packageId: string; text: string } | null>(null)
  const [repositoryNames, setRepositoryNames] = useState<Record<string, string>>({})
  const [reason, setReason] = useState(''), [readError, setReadError] = useState('')
  const canPrepare = target && (canManage || target.maintainerIds.includes(actorId))
  const prepared = target && lesson.target?.packageId === target.packageId && lesson.target.packageRevision === target.revision
    && (!lesson.target.base || lesson.target.base.versionId === target.draft.versionId && lesson.target.base.digest === target.draft.bodyDigest)
  const canPublish = target ? target.approverIds.includes(actorId) && (prepared || !lesson.target && canPrepare) : !selected && canManage && !lesson.target
  const canReturn = canManage || Boolean(lesson.target && target?.packageId === lesson.target.packageId && target.approverIds.includes(actorId))
  const compared = !readError && (target ? base?.packageId === target.packageId && base.revision === target.revision : !selected)
  const deciding = commands.locked || loading
  const locked = deciding || !compared
  const owns = useInteractionGuard()
  const repos = lesson.applicability.repos
  useEffect(() => {
    if (!repos?.length || !Object.hasOwn(desktopApi, 'cruxResources') || !desktopApi.cruxResources) return
    let current = true
    void desktopApi.cruxResources.list({ ...scope, limit: 64 }).then(reply => {
      if (current && owns() && reply.ok) setRepositoryNames(Object.fromEntries(reply.value.items.map(item => [item.resourceId, item.name])))
    }).catch(() => { /* Stable resource identifiers remain visible if names are unavailable. */ })
    return () => { current = false }
  }, [repos, scope.workspaceKey, scope.spaceId, owns])
  useEffect(() => {
    setBase(null)
    setReadError('')
    if (!target) return
    let current = true
    void api.read({ ...scope, packageId: target.packageId, versionId: target.draft.versionId }).then(reply => {
      if (!current || !owns()) return
      if (!reply.ok) { setReadError(reply.error); return }
      const value = reply.value
      if (value.epoch !== state.epoch || value.package.projectId !== lesson.projectId || value.package.spaceId !== lesson.spaceId
        || value.package.packageId !== target.packageId || value.package.revision !== target.revision
        || value.selected.versionId !== target.draft.versionId || value.selected.bodyDigest !== target.draft.bodyDigest) {
        setReadError('规则版本已变化，请重新核对。'); return
      }
      setBase({ revision: value.package.revision, packageId: value.package.packageId, text: value.text })
    }).catch(() => { if (current && owns()) setReadError('规则正文暂不可读。') })
    return () => { current = false }
  }, [api, scope.workspaceKey, scope.spaceId, target, state, owns])
  const decide = async (action: 'approve' | 'prepare' | 'return' | 'ignore'): Promise<void> => {
    if (!owns() || deciding || lesson.status !== 'submitted') return
    const envelope = { commandId: crypto.randomUUID(), expectedEpoch: state.epoch, expectedRevision: lesson.revision, lessonId: lesson.lessonId }
    let command: LessonCommand
    if (action === 'approve') {
      if (!canPublish || !compared) return
      command = { ...envelope, action, packageId: target?.packageId ?? null, expectedPackageRevision: target?.revision ?? null }
    } else if (action === 'prepare') {
      if (!canPrepare || !target || !compared || prepared) return
      command = { ...envelope, action, packageId: target.packageId, expectedPackageRevision: target.revision }
    } else {
      if (!canReturn || !reason.trim()) return
      command = { ...envelope, action, reason }
    }
    const receipt = await commands.submit(command)
    if (receipt && action === 'approve') onPublished?.()
  }
  return <Modal open placement="center" width={660} ariaLabel="审阅纠偏便签" onClose={close}>
    <div className="flex max-h-[var(--my-modal-max-height)] min-h-0 flex-col">
    <header className="shrink-0 space-y-1 border-b border-my-line p-4"><h3 className="break-words text-my-title font-medium">{lesson.title}</h3>
      <p className="my-item-description">来自 {lesson.source.task.taskId} · 第 {lesson.source.attempt} 次尝试</p></header>
    <div className="my-scrollbar min-h-0 flex-1 space-y-3 overflow-auto p-4">
      <p className="whitespace-pre-wrap break-words text-my-sm text-my-primary">{lesson.text}</p>
      {lesson.source.checkpoint && <p className="my-item-description break-all">来源代码检查点 {lesson.source.codeRevision ?? lesson.source.checkpoint.digest}</p>}
      <dl className="grid min-w-0 gap-2 text-my-sm sm:grid-cols-2">{[
        ['仓库', repos?.map(id => repositoryNames[id] ?? id)], ['目录', lesson.applicability.paths], ['适用动作', lesson.applicability.actions], ['排除动作', lesson.applicability.exclusions],
        ['模块', lesson.applicability.modules], ['阶段', lesson.applicability.stages], ['任务类型', lesson.applicability.taskTypeIds],
      ].map(([label, items]) => <div key={String(label)}><dt className="my-item-description">{label}</dt><dd className="break-words">{Array.isArray(items) && items.length ? items.join('、') : '不限'}</dd></div>)}</dl>
      <Field label="发布位置"><Select ariaLabel="发布位置" disabled={commands.busy || loading} value={selected} onChange={setSelected}
        options={[...(canManage ? [{ value: '', label: '新建空间规则' }] : []), ...rules.map(pkg => ({ value: pkg.packageId, label: pkg.draft.title }))]} /></Field>
      {selected && !target && <p role="alert" className="text-my-sm text-my-warning-text">原规则暂不可读取，请空间维护人重新核对。</p>}
      {target && lesson.target?.packageId === target.packageId && !prepared && <p role="alert" className="text-my-xs text-my-warning-text">待审规则已换版，请维护人重新比较并交给审批人。</p>}
      {readError && <FeedbackNotice variant="bar-compact" title="规则核对失败" description={readError}
        actions={<Button size="sm" disabled={loading} aria-busy={loading} onClick={reload}>核对当前版本</Button>} />}
      {target && compared && base && <div className="my-subview-stage space-y-1">
        {/* craft-ok: risk publishLesson 将便签名称、正文和适用范围发布到原规则，保留原规则的强制性 */}
        <p className="my-item-description break-words">将用便签名称、正文和适用范围替换「{target.draft.title}」v{target.draft.number}，发布为 v{target.draft.number + 1}。{target.draft.settings.kind === 'rule' && target.draft.settings.obligation === 'required' ? '后续适用任务必须采用。' : '后续任务可选择采用。'}</p>
        <SummaryDisclosure summary="阅读将被替换的规则"><p className="whitespace-pre-wrap break-words text-my-sm">{base.text}</p></SummaryDisclosure>
      </div>}
      {target && !compared && !readError && <LoadingState layout="inline" size="sm" delayed label="核对规则版本" />}
      {!target && !selected && canPublish && <p className="my-item-description">发布为 v1，作为后续任务的建议规则。</p>}
      {canPublish && <p className="my-item-description">规则正文随受管任务发送，仅在工程外保存。</p>}
      {prepared && !canPublish && <p role="status" className="my-item-description">待审批</p>}
      {canReturn && <SummaryDisclosure summary="退回或忽略"><div className="space-y-2 pt-2">
        <Field label="原因"><textarea className={textareaClass} disabled={commands.busy} value={reason} maxLength={2000} rows={2} onChange={event => setReason(event.target.value)} /></Field>
        <div className="flex flex-wrap gap-2"><Button size="sm" aria-busy={commands.activity?.action === 'return'} disabled={deciding || !reason.trim()} onClick={() => void decide('return')}>退回补充</Button>
          <Button size="sm" variant="ghost" aria-busy={commands.activity?.action === 'ignore'} disabled={deciding || !reason.trim()} onClick={() => void decide('ignore')}>忽略便签</Button></div>
      </div></SummaryDisclosure>}
      <GovernanceRecovery commands={commands} />
    </div>
    <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-my-line p-4">
      <div className="flex min-w-0 flex-1">
        {commands.busy && !commands.pending.length && <GovernanceActivity label="提交中" />}
      </div>
      <Button size="sm" variant="ghost" onClick={close}>关闭</Button>
      {canPublish ? <Button size="sm" variant="primary" aria-busy={commands.activity?.action === 'approve'} disabled={locked} onClick={() => void decide('approve')}>批准发布</Button>
        : canPrepare && !prepared && <Button size="sm" variant="primary" aria-busy={commands.activity?.action === 'prepare'} disabled={locked} onClick={() => void decide('prepare')}>交给审批人</Button>}
    </footer>
    </div>
  </Modal>
}
