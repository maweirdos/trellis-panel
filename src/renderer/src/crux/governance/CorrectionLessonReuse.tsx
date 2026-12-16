import { useEffect, useState, type JSX } from 'react'
import { effectiveTaskDescription, type CruxTask } from '@shared/crux'
import type { CruxWorkspaceContext } from '@shared/crux-remote'
import { supportsCorrectionLessons, type GovernanceVersion } from '@shared/team-governance'
import type { LessonRecord } from '@shared/team-lessons'
import { containsPrivateLessonData } from '@shared/team-rule-safety'
import { api } from '../../api'
import { Button, SummaryDisclosure } from '../../my/ui'
import type { TaskSourceOwner } from '../pages/task-detail/use-task-source'

type Props = { task: CruxTask; context: CruxWorkspaceContext; source: TaskSourceOwner }
type Check = { title: string; body: string; version: GovernanceVersion }
type Suggestion = { title: string; body: string; key: string; selected: boolean }

function similar(lesson: LessonRecord, task: CruxTask, actorId: string): boolean {
  const scope = lesson.applicability
  if (lesson.createdById !== actorId || lesson.status !== 'submitted' || lesson.source.task.taskId === task.id
    || lesson.source.task.spaceId !== task.spaceId || containsPrivateLessonData(lesson.text) || containsPrivateLessonData(lesson.title)) return false
  if (scope.taskTypeIds.length && !scope.taskTypeIds.includes(task.typeId ?? '')) return false
  if (scope.stages.length && (!task.workflow || !scope.stages.includes(task.workflow.stage))) return false
  const text = [task.title, effectiveTaskDescription(task), ...(task.acceptanceCriteria ?? [])].join('\n').normalize('NFKC').toLowerCase()
  const mentions = (term: string): boolean => text.includes(term.normalize('NFKC').toLowerCase())
  return !scope.exclusions?.some(mentions) && Boolean(scope.actions?.some(action => action.length > 1 && mentions(action)))
}

/** Only an adopted version enters execution. A similar correction is a personal reminder on this task. */
export function CorrectionLessonReuse({ context, task, source }: Props): JSX.Element | null {
  const [checks, setChecks] = useState<Check[]>([])
  const [suggestion, setSuggestion] = useState<Suggestion>()
  const [notice, setNotice] = useState('')
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const governance = Object.hasOwn(api, 'cruxGovernance') ? api.cruxGovernance : undefined
    const { instanceId, projectId, actorId, epoch } = context
    if (!supportsCorrectionLessons(governance) || !actorId || !instanceId || !projectId || !epoch || !source.available) return
    let current = true
    const ticket = source.ticket()
    const scope = { workspaceKey: context.key, spaceId: task.spaceId }
    const owns = (): boolean => current && source.owns(ticket)
    setChecks([])
    setSuggestion(undefined)
    setNotice('')
    const load = async (): Promise<void> => {
      const inputs = await governance.inputs({ ...scope, taskId: task.id, taskCreatedAt: task.createdAt })
      if (!owns() || !inputs.ok) return
      const read = inputs.value
      if (read.projectId !== projectId || read.instanceId !== instanceId || read.epoch !== epoch || read.taskId !== task.id
        || read.taskCreatedAt !== task.createdAt || read.spaceId !== task.spaceId) return
      const rules = read.current?.rules.filter(rule => rule.correctionLessonId || rule.lessonOrigin) ?? []
      if (rules.length) {
        const prepared: Check[] = []
        for (const rule of rules) {
          const { packageId, versionId } = rule
          const reply = await governance.read({ ...scope, packageId, versionId })
          if (!owns()) return
          if (!reply.ok || reply.value.instanceId !== instanceId || reply.value.epoch !== epoch
            || reply.value.package.spaceId !== task.spaceId || reply.value.package.projectId !== projectId
            || reply.value.selected.versionId !== versionId || reply.value.selected.packageId !== packageId
            || reply.value.selected.bodyDigest !== rule.bodyDigest || reply.value.package.withdrawnVersionIds.includes(versionId)) {
            setNotice(`「${rule.title}」已撤回或暂不可读，请核对本轮采用的版本。`)
            continue
          }
          prepared.push({ title: rule.title, version: rule, body: reply.value.text })
        }
        if (owns()) setChecks(prepared)
        return
      }
      if (!source.canWrite(ticket)) return
      let cursor: string | undefined
      do {
        const reply = await governance.lessons({ ...scope, status: 'submitted', cursor, limit: 50 })
        if (!owns() || !reply.ok || reply.value.instanceId !== instanceId || reply.value.projectId !== projectId
          || reply.value.spaceId !== task.spaceId || reply.value.epoch !== epoch) return
        for (const item of reply.value.page.items) {
          if (item.projectId !== projectId || item.spaceId !== task.spaceId || item.source.task.instanceId !== instanceId
            || item.source.task.projectId !== projectId || !similar(item, task, actorId)) continue
          const key = JSON.stringify(['crux.lesson.reminder.v1', context.key, actorId, instanceId, projectId, epoch,
            task.spaceId, task.id, task.createdAt, item.lessonId, item.revision])
          const decision = localStorage.getItem(key)
          if (decision === 'skip') continue
          setSuggestion({ title: item.title, body: item.text, key, selected: decision === 'keep' })
          return
        }
        const next = reply.value.page.nextCursor ?? undefined
        if (next === cursor) return
        cursor = next
      } while (cursor)
    }
    void load().catch(() => { if (owns()) setNotice('暂时无法核对项目经验。') })
    return () => { current = false }
  }, [context.key, context.epoch, context.actorId, context.authorizationRevision, context.revision, task.id, task.createdAt, task.updatedAt, source.available, revision])

  if (!source.available || (!checks.length && !suggestion && !notice)) return null
  function decide(item: Suggestion, selected: boolean): void {
    if (!source.canWrite()) return
    try {
      localStorage.setItem(item.key, selected ? 'keep' : 'skip')
      setSuggestion(selected ? { ...item, selected } : undefined)
    } catch { setNotice('本机无法保存这次选择，请检查可用存储空间。') }
  }
  return <section aria-label="本次检查依据" className="min-w-0 space-y-2">
    {checks.map(({ title, version, body }) => <div key={version.versionId} className="space-y-1">
      <h4 className="my-item-title break-words">已采用「{title}」v{version.number}</h4>
      <p className="whitespace-pre-wrap break-words text-my-sm text-my-primary">{body}</p>
      <SummaryDisclosure summary="查看依据">
        <p className="break-all">团队经验 · {version.byteLength} 字节 · SHA-256 {version.bodyDigest}</p>
      </SummaryDisclosure>
    </div>)}
    {suggestion && <div className="space-y-1">
      <p className="my-item-title break-words">{suggestion.selected ? `本机检查提醒 · ${suggestion.title}` : `你上次提交了「${suggestion.title}」，这次也要提醒自己检查吗？`}</p>
      <p className="whitespace-pre-wrap break-words text-my-sm">{suggestion.body}</p>
      <p className="my-item-description">这条经验待审核，选择仅保存在本机当前任务。</p>
      <div className="flex flex-wrap gap-1">
        {!suggestion.selected && <Button size="sm" variant="outline" onClick={() => decide(suggestion, true)}>留作提醒</Button>}
        <Button size="sm" variant="ghost" onClick={() => decide(suggestion, false)}>{suggestion.selected ? '移除提醒' : '本次跳过'}</Button>
      </div>
    </div>}
    {notice && <p role="status" className="my-item-description break-words">{notice}
      <Button size="sm" variant="ghost" onClick={() => setRevision(value => value + 1)}>重新核对</Button></p>}
  </section>
}
