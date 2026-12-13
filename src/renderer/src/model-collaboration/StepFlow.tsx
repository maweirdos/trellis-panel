import { useLayoutEffect, useRef, type JSX, type KeyboardEvent } from 'react'
import { CircleAlert, ClipboardList, Code2, GitFork, Hand, ListChecks, ScanSearch } from 'lucide-react'
import type { CollaborationStep } from '@shared/model-collaboration'
import type { ConversationModelCatalog } from '../conversation-workbench/useConversationModelCatalog'
import { describeTarget } from './StepModel'

const icons = { plan: ClipboardList, implement: Code2, review: ScanSearch, check: ListChecks }

export function orderSteps(steps: CollaborationStep[]) {
  const visited = new Set<string>()
  const stages: CollaborationStep[][] = []
  let remaining = steps
  while (remaining.length) {
    const ready = remaining.filter(step => step.dependsOn.every(parent => visited.has(parent)))
    if (!ready.length) break
    stages.push(ready)
    for (const step of ready) visited.add(step.id)
    remaining = remaining.filter(step => !visited.has(step.id))
  }
  const parallel = new Set(stages.filter(stage => stage.length > 1).flat().map(step => step.id))
  const invalid = remaining.length > 0 || visited.size !== steps.length ||
    steps.some(item => new Set(item.dependsOn).size !== item.dependsOn.length)
  return { ordered: [...stages.flat(), ...remaining], parallel, invalid }
}

export function dependsOn(steps: CollaborationStep[], candidate: CollaborationStep, id: string): boolean {
  const pending = [...candidate.dependsOn]
  const seen = new Set<string>()
  while (pending.length) {
    const parent = pending.pop()
    if (!parent || seen.has(parent)) continue
    if (parent === id) return true
    seen.add(parent)
    const step = steps.find(item => item.id === parent)
    if (step) pending.push(...step.dependsOn)
  }
  return false
}

export function withoutStep(steps: CollaborationStep[], removed: CollaborationStep): CollaborationStep[] {
  return steps.filter(item => item.id !== removed.id).map(item => {
    if (!item.dependsOn.includes(removed.id)) return item
    const parents = item.dependsOn.flatMap(id => id === removed.id ? removed.dependsOn : [id])
    return { ...item, dependsOn: [...new Set(parents)] }
  })
}

function Connections({ ordered, selected }: { ordered: CollaborationStep[]; selected: string }): JSX.Element {
  const edges = ordered.flatMap((step, index) => step.dependsOn.map(parent => ({
    start: ordered.findIndex(item => item.id === parent), end: index, active: step.id === selected || parent === selected
  }))).filter(edge => edge.start >= 0)
  return <svg aria-hidden="true" className="collaboration-flow-edges" preserveAspectRatio="none"
    viewBox={`0 0 32 ${ordered.length * 56}`} fill="none">
    {edges.sort((left, right) => Number(left.active) - Number(right.active)).map(({ start, end, active }) => {
      const from = start * 56 + 28
      const to = end * 56 + 28
      const lane = Math.max(2, 21 - (end - start) * 5)
      return <path key={`${start}-${end}`} className={active ? 'text-my-icon-secondary' : 'text-my-line-strong-1'}
        stroke="currentColor" strokeWidth={active ? 1.5 : 1} vectorEffect="non-scaling-stroke"
        d={`M28 ${from} H${lane + 6} Q${lane} ${from} ${lane} ${from + 6} V${to - 6} Q${lane} ${to} ${lane + 6} ${to} H28`} />
    })}
    {ordered.map((step, index) => <circle key={step.id} cx="28" cy={index * 56 + 28}
      r={selected === step.id ? 3.5 : 2.5} fill="currentColor" className={selected === step.id ? 'text-my-primary' : 'text-my-icon-tertiary'} />)}
  </svg>
}

export function StepFlow({ flow, selected, onSelect, catalog, concurrent, roles }: {
  flow: ReturnType<typeof orderSteps>
  selected: string
  onSelect: (id: string) => void
  catalog: ConversationModelCatalog
  concurrent: boolean
  roles?: readonly { id: string; name: string }[]
}): JSX.Element {
  const list = useRef<HTMLDivElement>(null)
  const { ordered, parallel, invalid } = flow
  const selectedIndex = ordered.findIndex(item => item.id === selected)
  useLayoutEffect(() => {
    const viewport = list.current?.parentElement
    const row = list.current?.children[selectedIndex]
    if (!viewport || !(row instanceof HTMLElement)) return
    const bottom = row.offsetTop + row.offsetHeight
    if (row.offsetTop < viewport.scrollTop) viewport.scrollTop = row.offsetTop
    else if (bottom > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = bottom - viewport.clientHeight
  }, [selectedIndex])

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const last = ordered.length - 1
    const next = event.key === 'ArrowDown' ? Math.min(last, index + 1) : event.key === 'ArrowUp' ? Math.max(0, index - 1)
      : event.key === 'Home' ? 0 : event.key === 'End' ? last : undefined
    if (next === undefined) return
    event.preventDefault()
    onSelect(ordered[next].id)
    list.current?.querySelectorAll('button')[next]?.focus()
  }

  return <div className="collaboration-flow my-scrollbar my-fade-scroll" aria-label="执行顺序" role="group">
    <div className="relative" ref={list}>
      {!invalid && <Connections ordered={ordered} selected={selected} />}
      {ordered.map((step, index) => {
        const Icon = icons[step.kind]
        const active = step.id === selected
        const target = step.target && describeTarget(catalog, step.target, step.kind)
        const role = step.agentId ? roles?.find(item => item.id === step.agentId)?.name ?? '原角色不可用' : undefined
        const message = step.kind === 'check' ? '本机检查' : target?.problem ?? target?.model.displayName ?? '待选模型'
        const detail = [message, ...(target?.parameters ?? [])].join(' · ')
        const parents = step.dependsOn.map(id => ordered.find(item => item.id === id)?.name ?? id)
        const prerequisite = parents.length ? `等待${parents.join('、')}` : '无前置步骤'
        return <div className="collaboration-flow-row" key={step.id}>
          <button type="button" className={`my-nav-item collaboration-flow-step rounded-my-base${active ? ' is-selected' : ''}`}
            aria-pressed={active} tabIndex={active ? 0 : -1} title={`${[step.name, role, prerequisite].filter(Boolean).join(' · ')}\n${detail}`}
            onKeyDown={event => navigate(event, index)} onClick={() => onSelect(step.id)}>
            <Icon size={15} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1">
                <span className="my-item-title truncate">{step.name || '未命名步骤'}</span>
                {step.confirmAfter && <Hand size={13} className="shrink-0" aria-label="完成后需确认" />}
                {role && <span className="my-item-description ml-auto truncate">{role}</span>}
              </span>
              <span className="my-item-description flex items-center gap-1">
                {parallel.has(step.id) && <><GitFork size={12} className="shrink-0" aria-hidden="true" />
                  <span className="shrink-0">{concurrent ? '可并行' : '同阶段'}</span></>}
                {target?.problem && <CircleAlert size={12} className="shrink-0 text-my-warning-text" aria-hidden="true" />}
                <span className="truncate">{detail}</span>
              </span>
              <span className="sr-only">{prerequisite}</span>
            </span>
          </button>
        </div>
      })}
    </div>
  </div>
}
