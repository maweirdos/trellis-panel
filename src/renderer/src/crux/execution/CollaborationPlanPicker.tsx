import { useMemo, useState, type JSX } from 'react'
import { RefreshCw } from 'lucide-react'
import type { CollaborationRun, CollaborationTeamRef } from '@shared/model-collaboration'
import { api } from '../../api'
import { useCollaborationRuns } from '../../model-collaboration/useCollaborationRuns'
import { matchesRun, useWorkbenchScope } from '../../model-collaboration/workbench-scope'
import { projectChoices, projectRootKey } from '../../my/navigation'
import { Button, Modal } from '../../my/ui'
import { useApp } from '../../store'
import { Field, Select } from '../ui'

interface Props {
  team: CollaborationTeamRef
  cwd: string
  onSelect(text: string): void
  onClose(): void
}

function versions(run: CollaborationRun) {
  if (run.status !== 'completed' || run.items.some(item => item.kind !== 'plan' && item.kind !== 'review')) return []
  return run.items.filter(item => item.status === 'completed').map(item => ({
    value: JSON.stringify([run.id, run.revision, item.id, item.attempt, item.commandId]),
    label: `${item.name} · 第 ${item.attempt} 次 · ${new Date(run.createdAt).toLocaleString()} · ${run.goal}`,
    runId: run.id,
    text: item.output,
  }))
}

function PlanVersions({ team, cwd, onSelect, onClose }: Props): JSX.Element {
  const owner = useWorkbenchScope(true, team)
  const [choice, setChoice] = useState<{ value: string; runId: string }>()
  const [error, setError] = useState('')
  const [checking, setChecking] = useState(false)
  const scope = useMemo(() => ({ cwd, team }), [cwd, team])
  const history = useCollaborationRuns(scope, choice?.runId, owner.current)
  const options = history.runs?.flatMap(versions) ?? []
  const selected = choice && history.detail && versions(history.detail).find(item => item.value === choice.value)
  const confirm = async (): Promise<void> => {
    if (!owner.current() || owner.restriction || checking || !selected?.text?.trim() || history.error) return
    const bridge = api.modelCollaboration
    if (!bridge) { setError('当前客户端无法读取协作记录。'); return }
    setChecking(true)
    try {
      const result = await bridge.list({ ...scope, runId: selected.runId })
      if (!owner.current()) return
      const run = result.ok && result.value.find(item => item.id === selected.runId && matchesRun(item, cwd, team))
      const verified = run && versions(run).find(item => item.value === selected.value && item.text === selected.text)
      if (!verified || !verified.text) {
        setError('原步骤或版本已变化，请刷新后重新选择。')
        return
      }
      onSelect(verified.text)
    } catch {
      if (owner.current()) setError('未能核对所选版本，请重新读取。')
    } finally {
      if (owner.current()) setChecking(false)
    }
  }
  const problem = owner.restriction || error || (history.error ? '无法读取原任务协作记录，请核对工程和权限。'
    : choice && history.detail && !selected?.text?.trim() ? '该版本没有可用正文，请重新选择。' : '')
  return <>
    <Field label="规划结果">
      <Select ariaLabel="规划结果" value={choice?.value ?? ''} placeholder="选择已完成的步骤…" disabled={checking || !options.length}
        options={options} onChange={value => { setChoice(options.find(item => item.value === value)); setError('') }} />
    </Field>
    {problem ? <p className="text-my-xs text-my-warning-text" role="alert">{problem}</p>
      : !history.runs || choice && !history.detail ? <p className="my-item-description" role="status">正在核对协作记录…</p>
        : !options.length ? <p className="my-item-description">当前工程没有已完成的只读协作。请在协作记录中确认规划步骤和评审结果。</p>
          : selected?.text && <div className="my-scrollbar max-h-64 overflow-auto whitespace-pre-wrap break-words text-my-sm text-my-primary">{selected.text}</div>}
    <p className="my-item-description">只将所选正文填入本机草稿。保存后团队可见，仍需提交评审、采纳并确认技术方案。</p>
    <footer className="flex flex-wrap justify-end gap-2">
      <Button size="sm" variant="ghost" className="mr-auto" disabled={checking} onClick={() => {
        setChoice(undefined); setError(''); history.refresh()
      }}><RefreshCw size={13} />刷新</Button>
      <Button size="sm" variant="outline" onClick={onClose}>取消</Button>
      <Button size="sm" variant="primary" disabled={checking || Boolean(problem) || !selected?.text?.trim()} onClick={() => void confirm()}>
        {checking ? '正在核对…' : '将此版填入草稿'}
      </Button>
    </footer>
  </>
}

export function CollaborationPlanPicker(props: Props): JSX.Element {
  const [root, setRoot] = useState(props.cwd)
  const currentRoot = useApp(state => state.snapshot?.meta.root)
  const recent = useApp(state => state.settings?.recentProjects)
  const roots = projectChoices(currentRoot ?? null, recent ?? [])
  const cwd = roots.find(path => projectRootKey(path) === projectRootKey(root)) ?? ''
  return <Modal open onClose={props.onClose} width={600} placement="center" ariaLabel="从协作选方案">
    <div className="my-scrollbar min-h-0 space-y-3 overflow-auto px-6 py-5">
      <h2 className="text-my-md font-semibold text-my-primary">从协作选方案</h2>
      <Field label="原协作工程">
        <Select ariaLabel="原协作工程" value={cwd} options={roots} placeholder="选择本机工程…" onChange={setRoot} />
      </Field>
      {cwd ? <PlanVersions key={cwd} {...props} cwd={cwd} /> : <div className="flex flex-wrap items-center gap-2">
        <p className="my-item-description mr-auto">请先在协作记录中打开原工程。</p>
        <Button size="sm" variant="outline" onClick={props.onClose}>关闭</Button>
      </div>}
    </div>
  </Modal>
}
