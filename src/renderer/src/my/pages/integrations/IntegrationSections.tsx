import { AlertCircle, Check, MoreHorizontal, Plus, Trash2 } from 'lucide-react'
import { useId, useLayoutEffect, useRef, type JSX, type ReactNode } from 'react'
import { Select } from '@/components/Select'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { Button, DisclosureGrid, Dropdown, DropdownItem, KnockIndicator, LoadingState, NumberTicker, ShimmerText, SummaryDisclosure, useRetainedValue } from '@/my/ui'
import type { IntegrationJob, IntegrationJobState, SyncPlan } from '@shared/integration-work'
import type { DingDelivery } from '@shared/dingtalk-integration'
import type { DeliveryReceipt } from '@shared/integrations'
import { useDelayedLoading } from './connect/helpers'

export type IntegrationResource<T> =
  | { state: 'loading' }
  | { state: 'unavailable' | 'denied' | 'error'; detail: string; action?: IntegrationSectionAction }
  | { state: 'ready'; data: T }

export interface IntegrationSectionAction {
  label: string
  onClick: () => void
  disabled?: boolean
  busy?: boolean
  variant?: 'outline' | 'soft' | 'ghost'
}

function SectionAction({ action }: { action: IntegrationSectionAction }): JSX.Element {
  return (
    <Button size="sm" variant={action.variant ?? 'outline'} aria-busy={action.busy} disabled={action.disabled || action.busy} onClick={action.onClick}>
      <ShimmerText active={Boolean(action.busy)}>{action.label}</ShimmerText>
    </Button>
  )
}

export function IntegrationError({ message }: { message: string | null }): JSX.Element {
  const retained = useRetainedValue(message || null)
  return (
    <DisclosureGrid open={Boolean(message)}>
      {retained && <FeedbackNotice variant="bar-compact" title="操作未完成" description={retained} />}
    </DisclosureGrid>
  )
}

export function IntegrationActionTitle({ busy, title }: { busy: boolean; title: string }): JSX.Element {
  const active = useDelayedLoading(busy)
  return (
    <>
      <ShimmerText active={active}>{title}</ShimmerText>
      <span role="status" className="sr-only">{busy ? '正在处理' : ''}</span>
    </>
  )
}

export const SYNC_STEPS = ['项目', '状态', '成员', '选项', '确认'] as const

export function IntegrationSyncSteps({ step }: { step: number }): JSX.Element {
  return (
    <ol aria-label="同步设置步骤" className="flex flex-wrap gap-x-5 gap-y-2 border-b border-my-line pb-4 text-my-sm tabular-nums">
      {SYNC_STEPS.map((label, index) => (
        <li key={label} aria-current={index + 1 === step ? 'step' : undefined} className="integration-sync-step">
          <span className="inline-grid h-4 w-4 place-items-center text-my-xs">
            {index + 1 < step ? <Check size={13} className="my-check-draw" aria-hidden="true" /> : index + 1}
          </span>
          {label}
        </li>
      ))}
    </ol>
  )
}

export function IntegrationSection({
  title,
  action,
  trailing,
  bodyFlush = false,
  children
}: {
  title: string
  action?: IntegrationSectionAction
  trailing?: ReactNode
  bodyFlush?: boolean
  children?: ReactNode
}): JSX.Element {
  const id = useId()
  return (
    <section aria-labelledby={id} className="preference-section integration-section">
      <header className="preference-section-heading">
        <div className="min-w-0 flex-1">
          <h2 id={id}>{title}</h2>
        </div>
        {(trailing || action) && (
          <div className="preference-section-action">
            {trailing}
            {action && <SectionAction action={action} />}
          </div>
        )}
      </header>
      {children && (
        bodyFlush ? (
          <div className="min-w-0">{children}</div>
        ) : (
          <div className="preference-section-body">
            <div className="space-y-3 py-4">{children}</div>
          </div>
        )
      )}
    </section>
  )
}

export function IntegrationResourceState({ resource }: { resource: Exclude<IntegrationResource<unknown>, { state: 'ready' }> }): JSX.Element {
  if (resource.state === 'loading') {
    return <LoadingState layout="inline" size="sm" delayed label="正在读取…" />
  }
  return (
    <FeedbackNotice
      variant="bar-compact"
      tone={resource.state === 'error' ? 'error' : 'warning'}
      title={resource.state === 'denied' ? '权限不足' : resource.state === 'error' ? '读取失败' : '暂不可用'}
      description={resource.detail}
      actions={resource.action && <SectionAction action={resource.action} />}
    />
  )
}

const planStates: Record<SyncPlan['state'], string> = {
  unverified: '尚未验证',
  active: '已启用',
  paused: '已暂停',
  degraded: '需要处理',
  blocked: '已阻止'
}

export function IntegrationPlanStatus({ state }: { state: SyncPlan['state'] | 'source-changed' }): JSX.Element {
  const active = state === 'active'
  const attention = state === 'degraded' || state === 'blocked' || state === 'source-changed'
  return (
    <span className="integration-status-pill" data-tone={active ? 'success' : attention ? 'warning' : 'neutral'}>
      {active && <KnockIndicator tone="success" mode="online" />}
      {attention && <AlertCircle size={12} aria-hidden="true" />}
      <span key={state} className="my-phase-swap">{state === 'source-changed' ? '来源待确认' : planStates[state]}</span>
    </span>
  )
}

type OperationState = IntegrationJobState | DeliveryReceipt['state'] | DingDelivery['state']

const operationLabels: Record<OperationState, string> = {
  prepared: '等待提交',
  dispatching: '发送中',
  pending: '等待发送结果',
  accepted: '钉钉已接受 · 送达未确认',
  delivered: '已送达',
  failed: '发送失败',
  uncertain: '结果待核实',
  queued: '排队中',
  dispatched: '已派发',
  running: '处理中',
  paused: '已暂停',
  'partially-failed': '部分失败',
  completed: '已完成',
  'cancel-requested': '正在取消',
  cancelled: '已取消',
  unknown: '结果待核实',
  'rollback-blocked': '无法回滚'
}

export function IntegrationJobStatus({ state }: { state: OperationState }): JSX.Element {
  const previous = useRef(state)
  const changed = previous.current !== state
  useLayoutEffect(() => { previous.current = state }, [state])
  const attention = ['unknown', 'uncertain', 'failed', 'partially-failed', 'rollback-blocked'].includes(state)
  const working = state === 'running' || state === 'cancel-requested'
  const confirmed = state === 'completed' || state === 'delivered'
  return (
    <span className="integration-job-status" data-attention={attention || undefined} aria-live="polite">
      {attention && <AlertCircle size={13} aria-hidden="true" />}
      {confirmed && <Check size={13} className={changed ? 'my-check-draw text-my-success-text' : 'text-my-success-text'} aria-hidden="true" />}
      <span key={state} className={changed ? 'my-phase-swap' : undefined}>
        <ShimmerText active={working}>{operationLabels[state]}</ShimmerText>
      </span>
    </span>
  )
}

interface IntegrationJobPresentation {
  job: IntegrationJob
  sourceLabel: string
  destinationLabel: string
  detail?: string
}

interface IntegrationHistoryPagination {
  hasMore: boolean
  next?: IntegrationSectionAction
  previous?: IntegrationSectionAction
}

/** Actions must retain the exact job/command/epoch/revision supplied by the native owner. */
export function IntegrationJobHistory({
  resource,
  jobActions,
  pagination
}: {
  resource: IntegrationResource<readonly IntegrationJobPresentation[]>
  jobActions?: (job: IntegrationJob) => readonly IntegrationSectionAction[]
  pagination?: IntegrationHistoryPagination
}): JSX.Element {
  if (resource.state !== 'ready') return <IntegrationResourceState resource={resource} />
  return (
    <div className="space-y-3">
      {pagination && (
        <p className="my-item-description tabular-nums">
          本页 <NumberTicker value={resource.data.length} /> 条
        </p>
      )}
      {!pagination && resource.data.length === 0 && <p className="my-item-description">暂无作业记录</p>}
      {resource.data.map(({ job, sourceLabel, destinationLabel, detail }) => {
        const actions = jobActions?.(job) ?? []
        const destination = /^(?:[a-z]:[\\/]|\/|\\\\)/i.test(destinationLabel)
          ? destinationLabel.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || destinationLabel
          : destinationLabel
        return (
          <article key={job.id} className="integration-history-row">
            <div className="min-w-0 flex-1 space-y-2">
              <p className="my-item-title break-words">{sourceLabel} → {destination}</p>
              <p className="my-item-description flex flex-wrap items-baseline gap-x-2 gap-y-1 tabular-nums">
                <time>{new Date(job.createdAt).toLocaleString()}</time>
                <span>
                  已处理 <NumberTicker value={job.counts.processed} />
                  {job.counts.total === null ? ' 项 · 总量未知' : ` / ${job.counts.total} 项`}
                </span>
                <span className="whitespace-nowrap">失败 {job.counts.failed} 项</span>
              </p>
              <SummaryDisclosure summary="记录详情">
                <div className="space-y-2 text-my-secondary">
                  {detail && <p className="break-words">{detail}</p>}
                  <p className="break-all">目标：{destinationLabel}</p>
                  <p className="break-all">来源实例：{job.source.instanceId}</p>
                  <p className="break-all">作业：{job.id}</p>
                  <p className="break-all">原始命令：{job.commandId}</p>
                </div>
              </SummaryDisclosure>
            </div>
            <IntegrationJobStatus state={job.state} />
            {job.state === 'unknown' ? (
              <div className="flex flex-wrap gap-2">
                {actions.map((action) => <SectionAction key={action.label} action={action} />)}
              </div>
            ) : actions.length > 0 && (
              <Dropdown
                align="right"
                trigger={({ open, toggle }) => (
                  <Button size="sm" variant="ghost" aria-label={`${sourceLabel}的记录操作`} aria-expanded={open} onClick={toggle}>
                    <MoreHorizontal size={15} />
                  </Button>
                )}
              >
                {(close) => (
                  <>
                    {actions.map((action) => (
                      <DropdownItem key={action.label} disabled={action.disabled || action.busy} onClick={() => { close(); action.onClick() }}>
                        {action.label}
                      </DropdownItem>
                    ))}
                  </>
                )}
              </Dropdown>
            )}
          </article>
        )
      })}
      {pagination && (
        <div className="flex flex-wrap items-center gap-2 text-my-xs text-my-tertiary">
          {pagination.previous && <SectionAction action={pagination.previous} />}
          {pagination.hasMore && pagination.next && <SectionAction action={pagination.next} />}
        </div>
      )}
    </div>
  )
}

export interface IntegrationMappingRow {
  id: string
  source: string
  target: string
  error?: string
}

export interface IntegrationMappingOption {
  value: string
  label: string
}

/** Controlled presentation: the provider owns validation, remote choices and persistence. */
export function IntegrationMappingEditor({
  label,
  rows,
  targets,
  sourceOptions,
  onChange,
  disabled = false
}: {
  label: string
  rows: readonly IntegrationMappingRow[]
  targets: IntegrationMappingOption[]
  sourceOptions?: IntegrationMappingOption[]
  onChange: (rows: IntegrationMappingRow[]) => void
  disabled?: boolean
}): JSX.Element {
  const id = useId()
  return (
    <fieldset disabled={disabled} className="space-y-3">
      <legend className="my-item-title mb-2">{label}</legend>
      {rows.map((row, index) => (
        <div key={row.id} className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-0 flex-1">
              {sourceOptions ? (
                <Select
                  ariaLabel={`${label}来源 ${index + 1}`}
                  className="w-full"
                  value={row.source}
                  disabled={disabled}
                  options={sourceOptions}
                  onChange={(source) => onChange(rows.map((item) => (item.id === row.id ? { ...item, source } : item)))}
                />
              ) : (
                <input
                  className="my-input w-full"
                  aria-label={`${label}来源 ${index + 1}`}
                  aria-invalid={Boolean(row.error)}
                  aria-describedby={row.error ? `${id}-${index}` : undefined}
                  disabled={disabled}
                  placeholder="来源名称"
                  value={row.source}
                  onChange={(event) => onChange(rows.map((item) => (item.id === row.id ? { ...item, source: event.target.value } : item)))}
                />
              )}
            </div>
            <span aria-hidden className="text-my-tertiary">→</span>
            <div className="min-w-0 flex-1">
              <Select
                ariaLabel={`${label}目标 ${index + 1}`}
                className="w-full"
                disabled={disabled}
                value={row.target}
                options={targets}
                onChange={(target) => onChange(rows.map((item) => (item.id === row.id ? { ...item, target } : item)))}
              />
            </div>
            <Button size="sm" variant="ghost" disabled={disabled} aria-label={`移除${label} ${index + 1}`} onClick={() => onChange(rows.filter((item) => item.id !== row.id))}>
              <Trash2 size={13} />
            </Button>
          </div>
          {row.error && <p id={`${id}-${index}`} role="alert" className="text-my-xs text-my-danger-text">{row.error}</p>}
        </div>
      ))}
      <Button size="sm" variant="outline" disabled={disabled} onClick={() => onChange([...rows, { id: crypto.randomUUID(), source: '', target: '' }])}>
        <Plus size={13} />
        添加映射
      </Button>
    </fieldset>
  )
}
