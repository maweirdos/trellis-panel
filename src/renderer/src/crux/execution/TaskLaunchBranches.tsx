import { ArrowRight, ChevronRight, CircleAlert, Cloud, GitBranch, Tag } from 'lucide-react'
import { useState, type JSX, type ReactNode } from 'react'
import { Select } from '@/components/Select'
import { Checkbox, DisclosureGrid } from '@/my/ui'
import { localBranchNames } from '@shared/task-launch-branches'
import type { BranchDraft, BranchPlan } from './launch-branches'

type Props = {
  plan: BranchPlan
  draft: BranchDraft
  worktree: boolean
  trusted: boolean
  focusedChild: boolean
  forceExpanded?: boolean
  onChange: (draft: BranchDraft) => void
  onPick: () => void
  children?: ReactNode
}

function AdditionalTargets({ plan, draft, onChange }: Pick<Props, 'plan' | 'draft' | 'onChange'>): JSX.Element | null {
  const { extraVersions, externalRef } = plan
  const selected = externalRef?.additionalFixTargets ?? []
  const [open, setOpen] = useState(selected.length > 0)
  if (!extraVersions.length) return null
  return <div className="min-w-0">
    <button type="button" className="te-modal-advanced-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="inline-flex items-center gap-1.5 text-my-secondary">
        <ChevronRight size={12} className="my-disclosure-chevron" data-open={open || undefined} aria-hidden="true" />
        同时修复其他版本
      </span>
      <span className="truncate text-my-tertiary">{selected.length ? `已选 ${selected.length} 个` : '可选'}</span>
    </button>
    <DisclosureGrid open={open} animated={extraVersions.length <= 40}>
      <div className="te-modal-advanced-panel">
        {extraVersions.map(({ versionId, name, choices, selected: checked }) => {
          const label = externalRef?.fixVersionDetails?.some(item => item.name === name && item.id !== versionId)
            ? `${name} · ${versionId}` : name
          const update = (enabled: boolean, key?: string, branch?: string): void => {
            const additionalFixTargets = [...selected]
            const index = selected.findIndex(item => item.versionId === versionId)
            if (enabled) {
              const targetBranches = Object.fromEntries(choices.map(({ member, target }) =>
                [member.relPath, member.relPath === key ? branch ?? '' : target]))
              additionalFixTargets[index === -1 ? selected.length : index] = { versionId, targetBranches }
            } else if (index !== -1) additionalFixTargets.splice(index, 1)
            onChange({ ...draft, additionalFixTargets })
          }
          return <div key={versionId} className="min-w-0">
            <label className="te-check-inline">
              <Checkbox ariaLabel={`同时修复 ${label}`} checked={checked} onChange={value => update(value)} />
              <span className="te-check-inline-label truncate" title={label}>{label}</span>
            </label>
            <DisclosureGrid open={checked}>
              <div className="flex flex-col gap-1.5 pt-2">
                {choices.map(({ member, options, target }) => (
                  <div key={member.relPath} className="te-branch-columns">
                    <span className="my-item-description truncate" title={member.repoRoot}>{member.repoName}</span>
                    <ArrowRight size={14} className="text-my-icon-tertiary" aria-hidden="true" />
                    <Select size="sm" className="w-full" ariaLabel={`${member.repoName} ${label} 目标分支`}
                      title={target} value={target} options={options} placeholder="选择目标" emptyContent="无匹配分支"
                      onChange={value => update(true, member.relPath, value)} />
                  </div>
                ))}
              </div>
            </DisclosureGrid>
          </div>
        })}
      </div>
    </DisclosureGrid>
  </div>
}

export function TaskLaunchBranches({ plan, draft, worktree, trusted, focusedChild, forceExpanded = false, onChange, onPick, children }: Props): JSX.Element {
  const { version, versions, externalRef, rows } = plan
  const [expanded, setExpanded] = useState<boolean>()
  const open = forceExpanded || (expanded ?? (focusedChild || plan.needsReview))
  const multiple = rows.length > 1
  const targets = [...new Set(rows.map(row => row.choice.targetBranch).filter(Boolean))]
  const summary = version?.name ?? (targets.length > 1 ? `${targets.length} 个目标` : targets[0] ?? '待选择')
  const checkedAt = externalRef?.versionsCheckedAt
  const hasRemote = rows.some(row => row.choice.remote && row.revision)
  const change = (next: BranchDraft): void => {
    setExpanded(true)
    onChange(next)
  }

  return (
    <div className="te-launch-branches">
      {!forceExpanded && (
        <button type="button" className="te-modal-advanced-toggle" aria-expanded={open} onClick={() => setExpanded(!open)}>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-my-secondary">
            <ChevronRight size={12} className="my-disclosure-chevron" data-open={open || undefined} aria-hidden="true" />
            {multiple ? `${rows.length} 个仓库` : focusedChild ? '仅此仓库' : '目标分支'}
          </span>
          <span className="inline-flex min-w-0 items-center gap-1.5 text-my-secondary">
            {plan.blocker ? <CircleAlert size={13} className="shrink-0 text-my-warning-text" aria-hidden="true" />
              : version ? <Tag size={13} className="shrink-0" aria-hidden="true" />
              : <GitBranch size={13} className="shrink-0" aria-hidden="true" />}
            <span className="truncate" title={summary}>{summary}</span>
            {externalRef?.additionalFixTargets?.length ? <span className="shrink-0 text-my-tertiary">+{externalRef.additionalFixTargets.length}</span> : null}
          </span>
        </button>
      )}
      <DisclosureGrid open={open} mode="flow" animated={!forceExpanded}>
        <div className={forceExpanded ? 'flex flex-col gap-2.5' : 'te-modal-advanced-panel'}>
          {children}
          {externalRef?.providerId === 'jira' && (
            <div className="flex min-w-0 items-center gap-2">
              <span className="te-field-label shrink-0">{versions && versions.length > 1 ? '主修复版本' : '修复版本'}</span>
              {versions?.length ? (
                <Select size="sm" className="flex-1" ariaLabel="Jira 修复版本" value={version?.id ?? ''}
                  placeholder="选择版本" options={versions.map((item, index) => ({
                    value: item.id ?? `unknown:${index}`,
                    label: versions.some(other => other !== item && other.name === item.name)
                      ? `${item.name} · ${item.id ?? '待核对'}` : item.name,
                    disabled: !externalRef.projectId || !item.id || item.archived,
                  }))}
                  onChange={versionId => change({ versionId,
                    additionalFixTargets: externalRef.additionalFixTargets?.filter(item => item.versionId !== versionId),
                  })} />
              ) : <span className="my-item-description">{plan.versionStatus === 'empty' ? '未指定' : '版本未知'}</span>}
              {checkedAt && <span className="truncate text-my-2xs text-my-tertiary" title={new Date(checkedAt).toLocaleString()}>
                记录于 {new Date(checkedAt).toLocaleDateString()}
              </span>}
            </div>
          )}
          <div className="te-branch-columns te-field-label">
            <span>{worktree ? '起点' : '当前分支'}</span>
            <span aria-hidden="true" />
            <span>应用目标</span>
          </div>
          {rows.map(({ member, base, choice, targets, missingMapping, revision, releaseMismatch }) => {
            const { relPath, repoName, currentBranch, remoteBranches, checkedAt: inspectedAt } = member
            const update = (patch: { base?: string; target?: string; sync?: boolean }): void => {
              change({ ...draft, confirmDirect: false, overrides: {
                ...draft.overrides, [relPath]: { ...draft.overrides?.[relPath], ...patch },
              } })
            }
            const mismatch = !worktree && currentBranch !== choice.targetBranch
            const warning = releaseMismatch || mismatch || (missingMapping && !choice.targetBranch)
            const reason = releaseMismatch ? '起点与修复版本不符' : mismatch ? '当前分支与目标不同' : '待选目标'
            return (
              <div key={relPath} className="min-w-0">
                {multiple && (
                  <div className="mb-1 flex min-w-0 items-center gap-1.5">
                    <span className="my-item-title truncate" title={member.repoRoot}>{relPath === '.' ? repoName : relPath}</span>
                    {worktree && currentBranch !== choice.baseBranch && <span className="truncate text-my-2xs text-my-tertiary">
                      当前 {currentBranch ?? '分离 HEAD'}
                    </span>}
                  </div>
                )}
                <div className="te-branch-columns">
                  {worktree && (relPath !== '.' || forceExpanded) ? (
                    <Select size="sm" className="w-full" ariaLabel={`${repoName} 起点`} value={base}
                      placeholder={currentBranch ? '选择起点' : '当前 HEAD'} title={base.replace(/^refs\/remotes\//, '')}
                      options={[
                        ...localBranchNames(member),
                        ...(remoteBranches ?? []).map(ref => ({ value: `refs/remotes/${ref}`, label: ref, icon: <Cloud size={13} /> })),
                      ]}
                      onChange={value => update({ base: value, sync: false })} />
                  ) : <span className="truncate text-my-xs text-my-secondary" title={base}>{base.replace(/^refs\/remotes\//, '') || '当前 HEAD'}</span>}
                  {warning ? <CircleAlert size={14} className="text-my-warning-text" aria-label={reason} />
                    : <ArrowRight size={14} className="text-my-icon-tertiary" aria-hidden="true" />}
                  <Select size="sm" className="w-full" ariaLabel={`${repoName} 目标分支`} title={choice.targetBranch}
                    value={choice.targetBranch ?? ''} options={targets} placeholder="选择目标"
                    emptyContent="无匹配分支" onChange={target => update({ target })} />
                </div>
                <DisclosureGrid open={Boolean(worktree && choice.remote)}>
                  <div className="flex min-w-0 items-center justify-between gap-2 pt-1.5">
                    {trusted && revision && (
                      <label className="te-check-inline min-w-0">
                        <Checkbox checked={Boolean(choice.fetchRevision)} onChange={sync => update({ sync })} ariaLabel={`同步 ${repoName} 的 ${choice.remote}`} />
                        <span className="te-check-inline-label truncate">同步 {choice.remote}</span>
                      </label>
                    )}
                    <span className="truncate text-my-2xs text-my-tertiary">
                      本地记录{inspectedAt ? ` · ${new Date(inspectedAt).toLocaleString()}` : ''}
                    </span>
                  </div>
                </DisclosureGrid>
              </div>
            )
          })}
          <AdditionalTargets plan={plan} draft={draft} onChange={change} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            {worktree && (!versions?.length || version) && (
              <label className="te-check-inline">
                <Checkbox checked={Boolean(draft.remember)} onChange={remember => change({ ...draft, remember })} ariaLabel="记住项目分支" />
                <span className="te-check-inline-label">记住{version ? '此版本' : '此项目'}的分支</span>
              </label>
            )}
            {worktree && hasRemote && !trusted && (
              <button type="button" className="te-inline-action" onClick={onPick}>重选目录以启用同步</button>
            )}
            {plan.directMismatch && (
              <label className="te-check-inline">
                <Checkbox checked={Boolean(draft.confirmDirect)} onChange={confirmDirect => change({ ...draft, confirmDirect })}
                  ariaLabel="确认修改原项目当前分支" />
                <span className="te-check-inline-label">确认直接修改原项目当前分支</span>
              </label>
            )}
          </div>
        </div>
      </DisclosureGrid>
    </div>
  )
}
