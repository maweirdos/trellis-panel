import { Check, ChevronDown, FolderDown, FolderGit2, Loader2, Plus, RefreshCw, ShoppingBag, Trash2, UserRound, Wrench, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { api, hasIpc } from '@/api'
import { confirmDialog } from '@/components/Dialogs'
import { AgentAvatar } from '@/crux/AgentAvatar'
import { SKILL_MARKET_PRESETS } from '@/crux/collaboration-platform-store'
import { useCrux } from '@/crux/store'
import { Field, inputClass, PageHeader, Select, textareaClass } from '@/crux/ui'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { MOTION_EXIT_MS, usePresence, type PresenceState } from '@/my/motion'
import { Button, Checkbox, Dropdown, DropdownHeader, DropdownItem, EmptyState, Modal, SearchInput, Tabs, Tooltip, useRetainedValue } from '@/my/ui'
import { useApp } from '@/store'
import type { CruxAgent, CruxSkill } from '@shared/crux'
import type { LocalSkillCandidate } from '@shared/space-context'

type SkillScopeFilter = 'all' | 'in_use' | 'unused' | 'space'

/**
 * 空间技能枢纽（SKILL.md）：
 * 统一页头 + 共享 Tabs 筛选 + 行内 1-click Agent 绑定 + 本机技能发现导入 + 右侧编辑抽屉。
 */
export function SkillsPage(): JSX.Element | null {
  const { snapshot, currentSpaceId, workspaceContext, busy, run, setModule } = useCrux(useShallow((s) => ({
    snapshot: s.snapshot,
    currentSpaceId: s.currentSpaceId,
    workspaceContext: s.workspaceContext,
    busy: s.busy,
    run: s.run,
    setModule: s.setModule
  })))
  const [scopeTab, setScopeTab] = useState<SkillScopeFilter>('all')
  const [keyword, setKeyword] = useState('')
  const [selected, setSelected] = useState<CruxSkill | 'new' | null>(null)
  const [importOpen, setImportOpen] = useState(false)

  const canDiscoverLocal = Boolean(
    hasIpc && api && Object.hasOwn(api, 'cruxSpaceContext') && typeof api.cruxSpaceContext?.discoverLocalSkills === 'function'
  )

  const liveSelected = !snapshot
    ? null
    : selected === 'new'
      ? 'new'
      : selected
        ? snapshot.skills.find((s) => s.id === selected.id) ?? null
        : null
  const drawerPresence = usePresence(Boolean(liveSelected), MOTION_EXIT_MS)
  const retainedSelected = useRetainedValue(liveSelected)
  const renderedSelected = liveSelected ?? retainedSelected

  if (!snapshot) return null

  const activeAgents = snapshot.agents.filter((a) => !a.archived)
  const currentSpaceAgents = activeAgents.filter((a) => !currentSpaceId || a.spaceId === currentSpaceId)
  const allVisible = snapshot.skills.filter((skill) => !skill.spaceId || skill.spaceId === currentSpaceId)
  const q = keyword.trim().toLowerCase()
  const activeSpaceId = currentSpaceId ?? snapshot.spaces.find((s) => !s.archived)?.id ?? ''

  const counts = {
    all: allVisible.length,
    in_use: allVisible.filter((skill) => activeAgents.some((a) => a.skillIds.includes(skill.id))).length,
    unused: allVisible.filter((skill) => !activeAgents.some((a) => a.skillIds.includes(skill.id))).length,
    space: allVisible.filter((skill) => skill.spaceId === currentSpaceId).length
  }

  const skills = allVisible.filter((skill) => {
    const usedCount = activeAgents.filter((a) => a.skillIds.includes(skill.id)).length
    if (scopeTab === 'in_use' && usedCount === 0) return false
    if (scopeTab === 'unused' && usedCount > 0) return false
    if (scopeTab === 'space' && skill.spaceId !== currentSpaceId) return false
    return `${skill.name} ${skill.description ?? ''}`.toLowerCase().includes(q)
  })

  const toggleBindAgent = async (skill: CruxSkill, agent: CruxAgent, bind: boolean): Promise<void> => {
    if (busy) return
    const nextSkillIds = bind
      ? [...new Set([...agent.skillIds, skill.id])]
      : agent.skillIds.filter((id) => id !== skill.id)
    await run('更新 Agent 技能绑定', () => api.crux.saveAgent({
      id: agent.id,
      spaceId: agent.spaceId,
      name: agent.name,
      description: agent.description,
      avatarId: agent.avatarId,
      instructions: agent.instructions,
      skillIds: nextSkillIds,
      repositories: agent.repositories,
      runtimeKind: agent.runtimeKind,
      workingDirectory: agent.workingDirectory,
      knowledgeScope: agent.knowledgeScope,
      kbCollectionIds: agent.kbCollectionIds,
      enabled: agent.enabled,
      archived: agent.archived
    }))
  }

  const removeSkill = async (skill: CruxSkill): Promise<void> => {
    const bound = snapshot.agents.filter((a) => a.skillIds.includes(skill.id))
    if (!await confirmDialog({
      title: `删除技能「${skill.name}」？`,
      message: bound.length ? `将同步解除 ${bound.length} 个 Agent 的绑定。` : '删除后无法恢复。',
      confirmText: '删除',
      danger: true
    })) return
    const res = await run('删除技能', () => api.crux.removeSkill({ id: skill.id }))
    if (res?.ok && selected !== 'new' && selected?.id === skill.id) setSelected(null)
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-hidden lg:flex-row">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
        <PageHeader
          title="技能"
          actions={
            <div className="flex items-center gap-2">
              {canDiscoverLocal && activeSpaceId && (
                <Button size="sm" variant="outline" onClick={() => setImportOpen(true)}>
                  <FolderDown size={14} />
                  <span>导入本机技能</span>
                </Button>
              )}
              <Dropdown
                align="right"
                width={184}
                trigger={({ toggle, open }) => (
                  <Button
                    size="sm"
                    variant={liveSelected ? 'outline' : 'soft'}
                    aria-expanded={open}
                    onClick={toggle}
                  >
                    <Plus size={14} />
                    <span>添加技能</span>
                    <ChevronDown size={13} />
                  </Button>
                )}
              >
                {(close) => (
                  <>
                    <DropdownItem icon={<Plus size={14} />} onClick={() => { close(); setSelected('new') }}>
                      手动编写
                    </DropdownItem>
                    {canDiscoverLocal && activeSpaceId && (
                      <DropdownItem icon={<FolderDown size={14} />} onClick={() => { close(); setImportOpen(true) }}>
                        导入本机技能
                      </DropdownItem>
                    )}
                    <DropdownItem icon={<ShoppingBag size={14} />} onClick={() => { close(); setModule('marketplace') }}>
                      技能市场
                    </DropdownItem>
                  </>
                )}
              </Dropdown>
            </div>
          }
        />

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
          <Tabs
            tabs={[
              { id: 'all' as SkillScopeFilter, label: '全部', count: counts.all },
              { id: 'in_use' as SkillScopeFilter, label: '使用中', count: counts.in_use },
              { id: 'unused' as SkillScopeFilter, label: '未使用', count: counts.unused },
              { id: 'space' as SkillScopeFilter, label: '当前空间', count: counts.space }
            ]}
            active={scopeTab}
            onChange={setScopeTab}
            ariaLabel="技能筛选"
          />

          <SearchInput
            size="sm"
            value={keyword}
            onChange={setKeyword}
            placeholder="搜索技能"
            ariaLabel="搜索技能"
            className="w-56"
          />
        </div>

        <div className="my-scrollbar min-h-0 flex-1 overflow-y-auto pr-1">
          {skills.length === 0 ? (
            <EmptyState
              icon={<Wrench size={26} />}
              title={keyword.trim() ? '未找到匹配技能' : '暂无技能'}
              action={
                !keyword.trim() ? (
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button size="sm" variant="primary" onClick={() => setSelected('new')}>
                      <Plus size={14} />
                      <span>创建技能</span>
                    </Button>
                    {canDiscoverLocal && activeSpaceId && (
                      <Button size="sm" variant="outline" onClick={() => setImportOpen(true)}>
                        <FolderDown size={14} />
                        <span>导入本机技能</span>
                      </Button>
                    )}
                    <Button size="sm" variant="outline" onClick={() => setModule('marketplace')}>
                      <ShoppingBag size={14} />
                      <span>技能市场</span>
                    </Button>
                  </div>
                ) : undefined
              }
            />
          ) : (
            <div key={scopeTab} className="my-subview-stage my-card overflow-hidden">
              <div className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1.1fr)_88px] border-b border-my-line bg-my-layer-1 px-4 py-2 text-my-2xs font-normal text-my-secondary">
                <span>名称</span>
                <span>绑定 Agent</span>
                <span className="text-right">范围</span>
              </div>
              <div className="divide-y divide-my-line">
                {skills.map((skill) => {
                  const eligibleForRow = skill.spaceId
                    ? activeAgents.filter((a) => a.spaceId === skill.spaceId)
                    : currentSpaceAgents
                  const bound = activeAgents.filter((a) => a.skillIds.includes(skill.id))
                  const isSelected = liveSelected !== 'new' && liveSelected?.id === skill.id
                  return (
                    <div
                      key={skill.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => setSelected(skill)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          setSelected(skill)
                        }
                      }}
                      className={`grid w-full cursor-pointer grid-cols-[minmax(0,1.4fr)_minmax(0,1.1fr)_88px] items-center gap-3 px-4 py-3 text-left transition-colors duration-fast ease-out ${
                        isSelected ? 'bg-my-layer-2' : 'hover:bg-my-layer-1'
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <span className="collab-tone-avatar grid h-8 w-8 shrink-0 place-items-center rounded-my-base" data-tone="indigo">
                          <Wrench size={15} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="my-item-title block truncate text-my-sm text-my-primary">{skill.name}</span>
                          {skill.description && (
                            <span className="block truncate text-my-2xs text-my-tertiary">{skill.description}</span>
                          )}
                        </span>
                      </span>

                      <div
                        className="flex min-w-0 flex-wrap items-center gap-1.5 text-my-xs text-my-secondary"
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => e.stopPropagation()}
                      >
                        {bound.slice(0, 3).map((ag) => (
                          <span key={ag.id} className="my-chip gap-1.5">
                            <AgentAvatar avatarId={ag.avatarId} size={15} />
                            <span className="max-w-[110px] truncate">{ag.name}</span>
                          </span>
                        ))}
                        {bound.length > 3 && (
                          <span className="my-chip tabular-nums text-my-tertiary">+{bound.length - 3}</span>
                        )}
                        {eligibleForRow.length > 0 ? (
                          <Dropdown
                            align="left"
                            width={220}
                            trigger={({ toggle, open }) => (
                              <Tooltip label="绑定或解绑 Agent">
                                <button
                                  type="button"
                                  aria-label={`为 ${skill.name} 绑定 Agent`}
                                  aria-expanded={open}
                                  disabled={busy}
                                  onClick={toggle}
                                  className="inline-flex h-6 items-center gap-1 rounded-my-base border border-dashed border-my-line px-1.5 text-my-2xs text-my-tertiary transition-colors hover:border-my-line-strong hover:bg-my-panel hover:text-my-primary"
                                >
                                  <Plus size={11} />
                                  {bound.length === 0 && <span>绑定 Agent</span>}
                                </button>
                              </Tooltip>
                            )}
                          >
                            {() => (
                              <>
                                <DropdownHeader>绑定到空间 Agent</DropdownHeader>
                                {eligibleForRow.map((ag) => {
                                  const checked = ag.skillIds.includes(skill.id)
                                  return (
                                    <DropdownItem
                                      key={ag.id}
                                      selected={checked}
                                      disabled={busy}
                                      icon={<AgentAvatar avatarId={ag.avatarId} size={16} />}
                                      onClick={() => void toggleBindAgent(skill, ag, !checked)}
                                    >
                                      <span className="flex w-full items-center justify-between gap-2">
                                        <span className="truncate">{ag.name}</span>
                                        {checked && <Check size={12} className="shrink-0 text-my-primary" />}
                                      </span>
                                    </DropdownItem>
                                  )
                                })}
                              </>
                            )}
                          </Dropdown>
                        ) : bound.length === 0 ? (
                          <span className="text-my-tertiary">未绑定</span>
                        ) : null}
                      </div>

                      <span className="text-right text-my-2xs text-my-tertiary">
                        {skill.spaceId ? '当前空间' : '组织共享'}
                      </span>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      {drawerPresence.mounted && renderedSelected && (
        <SkillInspectorDrawer
          key={renderedSelected === 'new' ? 'new' : renderedSelected.id}
          skill={renderedSelected === 'new' ? null : renderedSelected}
          defaultSpaceId={currentSpaceId ?? undefined}
          presenceState={drawerPresence.state}
          onClose={() => setSelected(null)}
          onDelete={renderedSelected === 'new' ? undefined : () => void removeSkill(renderedSelected)}
          onToggleBindAgent={toggleBindAgent}
        />
      )}

      {canDiscoverLocal && activeSpaceId && (
        <ImportLocalSkillsModal
          open={importOpen}
          scopeKey={workspaceContext.key}
          spaceId={activeSpaceId}
          existingSkills={snapshot.skills}
          busy={busy}
          onClose={() => setImportOpen(false)}
          onImport={async (candidates, targetSpaceId) => {
            let imported = 0
            let failed = 0
            for (const candidate of candidates) {
              const existing = snapshot.skills.find(
                (sk) => (sk.spaceId ?? '') === targetSpaceId && sk.name.toLowerCase() === candidate.name.toLowerCase()
              )
              const res = await run(`导入技能 ${candidate.name}`, () => api.crux.saveSkill({
                id: existing?.id,
                spaceId: targetSpaceId || undefined,
                name: candidate.name,
                description: candidate.description || undefined,
                content: candidate.content
              }))
              if (res?.ok) imported += 1
              else failed += 1
            }
            if (imported > 0) {
              useApp.getState().pushToast({
                kind: failed > 0 ? 'warn' : 'info',
                title: failed > 0 ? `已导入 ${imported} 项技能，${failed} 项失败` : `已导入 ${imported} 项本机技能`
              })
              setImportOpen(false)
            }
          }}
        />
      )}
    </div>
  )
}

function ImportLocalSkillsModal({
  open,
  scopeKey,
  spaceId,
  existingSkills,
  busy,
  onClose,
  onImport
}: {
  open: boolean
  scopeKey: string
  spaceId: string
  existingSkills: readonly CruxSkill[]
  busy: boolean
  onClose: () => void
  onImport: (candidates: readonly LocalSkillCandidate[], targetSpaceId: string) => Promise<void>
}): JSX.Element {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [candidates, setCandidates] = useState<LocalSkillCandidate[]>([])
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [keyword, setKeyword] = useState('')
  const [targetScope, setTargetScope] = useState<string>(spaceId)
  const [importing, setImporting] = useState(false)
  const existingSkillsRef = useRef(existingSkills)
  existingSkillsRef.current = existingSkills
  const scanSeqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      scanSeqRef.current += 1
    }
  }, [])

  useEffect(() => {
    setTargetScope(spaceId)
  }, [spaceId])

  const loadCandidates = useCallback(async (): Promise<void> => {
    if (!hasIpc || !api || !Object.hasOwn(api, 'cruxSpaceContext') || !api.cruxSpaceContext) return
    const seq = ++scanSeqRef.current
    setLoading(true)
    setError(null)
    try {
      const res = await api.cruxSpaceContext.discoverLocalSkills({ scopeKey, spaceId })
      if (!mountedRef.current || scanSeqRef.current !== seq) return
      if (!res.ok) {
        setError(res.error)
        setCandidates([])
        return
      }
      setCandidates(res.data)
      const existingNames = new Set(
        existingSkillsRef.current
          .filter((sk) => (sk.spaceId ?? '') === spaceId)
          .map((sk) => sk.name.toLowerCase())
      )
      setSelectedIds(new Set(
        res.data
          .filter((item) => item.source === 'repo' && !existingNames.has(item.name.toLowerCase()))
          .map((item) => item.id)
      ))
    } catch (cause) {
      if (!mountedRef.current || scanSeqRef.current !== seq) return
      setError(cause instanceof Error ? cause.message : '扫描本机技能失败')
    } finally {
      if (mountedRef.current && scanSeqRef.current === seq) {
        setLoading(false)
      }
    }
  }, [scopeKey, spaceId])

  useEffect(() => {
    if (open) {
      void loadCandidates()
    } else {
      scanSeqRef.current += 1
    }
  }, [open, loadCandidates])

  const existingInScope = useMemo(
    () => new Set(
      existingSkills
        .filter((sk) => (sk.spaceId ?? '') === targetScope)
        .map((sk) => sk.name.toLowerCase())
    ),
    [existingSkills, targetScope]
  )

  const filtered = useMemo(() => {
    const q = keyword.trim().toLowerCase()
    if (!q) return candidates
    return candidates.filter((item) =>
      `${item.name} ${item.description} ${item.sourceLabel} ${item.filePath}`.toLowerCase().includes(q)
    )
  }, [candidates, keyword])

  const toggleId = (id: string): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const allFilteredSelected = filtered.length > 0 && filtered.every((item) => selectedIds.has(item.id))

  const toggleSelectAllFiltered = (): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (allFilteredSelected) {
        for (const item of filtered) next.delete(item.id)
      } else {
        for (const item of filtered) next.add(item.id)
      }
      return next
    })
  }

  const selectedCandidates = candidates.filter((item) => selectedIds.has(item.id))
  const overwriteCount = selectedCandidates.filter((item) => existingInScope.has(item.name.toLowerCase())).length

  const handleConfirm = async (): Promise<void> => {
    if (selectedCandidates.length === 0 || importing || busy) return
    setImporting(true)
    try {
      await onImport(selectedCandidates, targetScope)
    } finally {
      setImporting(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} width={600} placement="center" ariaLabel="导入本机技能">
      <div className="flex max-h-[var(--my-modal-max-height)] flex-col bg-my-canvas">
        <header className="flex shrink-0 items-center justify-between border-b border-my-line px-5 py-3.5">
          <div className="flex items-center gap-2">
            <h2 className="text-my-md font-medium text-my-primary">导入本机技能</h2>
            {!loading && candidates.length > 0 && (
              <span className="my-chip tabular-nums text-my-tertiary">{candidates.length}</span>
            )}
          </div>
          <div className="flex items-center gap-1">
            <Tooltip label="重新扫描">
              <Button size="sm" variant="ghost" aria-label="重新扫描本机技能" disabled={loading} onClick={() => void loadCandidates()}>
                <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
              </Button>
            </Tooltip>
            <Button size="sm" variant="ghost" aria-label="关闭弹窗" onClick={onClose}>
              <X size={15} />
            </Button>
          </div>
        </header>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-my-line bg-my-layer-1 px-5 py-2.5">
          <div className="flex items-center gap-2">
            <span className="text-my-xs text-my-secondary">导入至</span>
            <Select
              className="w-36"
              value={targetScope}
              onChange={setTargetScope}
              options={[
                { value: spaceId, label: '当前空间' },
                { value: '', label: '组织共享' }
              ]}
            />
          </div>
          <div className="flex items-center gap-2">
            {candidates.length > 0 && (
              <Button size="sm" variant="ghost" onClick={toggleSelectAllFiltered}>
                {allFilteredSelected ? '取消全选' : '全选'}
              </Button>
            )}
            <SearchInput
              size="sm"
              value={keyword}
              onChange={setKeyword}
              placeholder="筛选技能"
              ariaLabel="筛选本机技能"
              className="w-44"
            />
          </div>
        </div>

        <div className="my-scrollbar min-h-0 flex-1 overflow-y-auto px-5 py-3">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-my-xs text-my-secondary">
              <Loader2 size={15} className="animate-spin motion-reduce:animate-none" />
              <span>正在扫描空间仓库与用户目录…</span>
            </div>
          ) : error ? (
            <FeedbackNotice
              variant="bar"
              title="扫描本机技能失败"
              description={error}
              actions={<Button size="sm" variant="outline" onClick={() => void loadCandidates()}>重试</Button>}
            />
          ) : filtered.length === 0 ? (
            <EmptyState
              icon={<FolderDown size={24} />}
              title={keyword.trim() ? '无匹配结果' : '未发现本机 SKILL.md'}
            />
          ) : (
            <div className="space-y-1.5">
              {filtered.map((item) => {
                const checked = selectedIds.has(item.id)
                const alreadyExists = existingInScope.has(item.name.toLowerCase())
                return (
                  <label
                    key={item.id}
                    className={`flex cursor-pointer items-start gap-3 rounded-my-base border px-3 py-2.5 transition-colors ${
                      checked
                        ? 'border-my-line-strong bg-my-layer-2'
                        : 'border-my-line bg-my-panel hover:bg-my-layer-1'
                    }`}
                  >
                    <span className="mt-0.5 shrink-0">
                      <Checkbox
                        checked={checked}
                        disabled={importing}
                        ariaLabel={`选择 ${item.name}`}
                        onChange={() => toggleId(item.id)}
                      />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="my-item-title truncate text-my-sm text-my-primary">{item.name}</span>
                        <span className="my-chip gap-1 text-my-2xs text-my-secondary">
                          {item.source === 'repo' ? <FolderGit2 size={11} /> : <UserRound size={11} />}
                          <span className="max-w-[140px] truncate">{item.sourceLabel}</span>
                        </span>
                        {alreadyExists && (
                          <span className="rounded-my-base bg-my-warning-subtle px-1.5 py-0.5 text-my-2xs text-my-warning-text">
                            同名覆盖
                          </span>
                        )}
                      </span>
                      {item.description && (
                        <span className="mt-0.5 block truncate text-my-2xs text-my-secondary">{item.description}</span>
                      )}
                      <span className="mt-0.5 block truncate font-mono text-my-2xs text-my-tertiary" title={item.filePath}>
                        {item.filePath}
                      </span>
                    </span>
                  </label>
                )
              })}
            </div>
          )}
        </div>

        <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-my-line px-5 py-3">
          <span className="text-my-2xs text-my-tertiary">
            {overwriteCount > 0 ? `将更新 ${overwriteCount} 项同名技能` : ''}
          </span>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="ghost" disabled={importing} onClick={onClose}>取消</Button>
            <Button
              size="sm"
              variant="primary"
              disabled={selectedCandidates.length === 0 || importing || busy}
              onClick={() => void handleConfirm()}
            >
              {importing ? '导入中…' : `导入所选 (${selectedCandidates.length})`}
            </Button>
          </div>
        </footer>
      </div>
    </Modal>
  )
}

function SkillInspectorDrawer({
  skill,
  defaultSpaceId,
  presenceState = 'open',
  onClose,
  onDelete,
  onToggleBindAgent
}: {
  skill: CruxSkill | null
  defaultSpaceId?: string
  presenceState?: PresenceState
  onClose: () => void
  onDelete?: () => void
  onToggleBindAgent: (skill: CruxSkill, agent: CruxAgent, bind: boolean) => Promise<void>
}): JSX.Element {
  const { snapshot, busy, run } = useCrux(useShallow((s) => ({ snapshot: s.snapshot, busy: s.busy, run: s.run })))
  const [name, setName] = useState(skill?.name ?? '')
  const [description, setDescription] = useState(skill?.description ?? '')
  const [scope, setScope] = useState(skill ? (skill.spaceId ?? '') : (defaultSpaceId ?? ''))
  const [content, setContent] = useState(skill?.content ?? '')

  const save = async (): Promise<void> => {
    if (!name.trim() || !content.trim() || busy) return
    const res = await run(skill ? '保存技能' : '创建技能', () => api.crux.saveSkill({
      id: skill?.id,
      spaceId: scope || undefined,
      name: name.trim(),
      description: description.trim() || undefined,
      content: content.trim()
    }))
    if (res?.ok && !skill) onClose()
  }

  const eligibleAgents = (snapshot?.agents ?? []).filter((a) => !a.archived && (!scope || a.spaceId === scope))
  const disabledReason = !name.trim()
    ? '请输入技能名称'
    : !content.trim()
      ? '请输入指令正文'
      : null

  return (
    <aside
      ref={(node) => { node?.toggleAttribute('inert', presenceState === 'closing') }}
      data-task-presentation="preview"
      data-state={presenceState}
      aria-hidden={presenceState === 'closing' || undefined}
      className="my-card my-task-surface flex max-h-[52vh] w-full shrink-0 flex-col overflow-hidden lg:h-full lg:max-h-none lg:w-[400px]"
    >
      <header className="flex shrink-0 items-center justify-between border-b border-my-line px-4 py-2.5">
        <h2 className="min-w-0 flex-1 truncate text-my-sm font-medium text-my-primary">
          {skill ? skill.name : '新建技能'}
        </h2>
        <div className="flex shrink-0 items-center gap-1">
          {onDelete && (
            <Tooltip label="删除技能">
              <Button size="sm" variant="ghost" aria-label="删除技能" onClick={onDelete} className="text-my-danger-text">
                <Trash2 size={14} />
              </Button>
            </Tooltip>
          )}
          <Button size="sm" variant="ghost" aria-label="关闭抽屉" onClick={onClose}>
            <X size={15} />
          </Button>
        </div>
      </header>

      <div className="my-scrollbar my-fade-scroll flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-4">
        {!skill && (
          <div>
            <div className="mb-1.5 pl-0.5 text-my-2xs text-my-secondary">预设模板</div>
            <div className="flex flex-wrap gap-1.5">
              {SKILL_MARKET_PRESETS.slice(0, 3).map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => { setName(preset.name); setDescription(preset.description); setContent(preset.content) }}
                  className="rounded-my-base border border-my-line bg-my-canvas px-2.5 py-1 text-my-2xs text-my-secondary transition-colors hover:border-my-line-strong hover:bg-my-layer-1 hover:text-my-primary"
                >
                  {preset.name}
                </button>
              ))}
            </div>
          </div>
        )}

        <Field label="名称">
          <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="PR 代码审查清单" />
        </Field>
        <Field label="简介">
          <input className={inputClass} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="可选" />
        </Field>
        <Field label="范围">
          <Select
            className="w-full"
            disabled={Boolean(skill)}
            value={scope}
            onChange={setScope}
            options={[
              ...(defaultSpaceId ? [{ value: defaultSpaceId, label: '当前空间' }] : []),
              { value: '', label: '组织共享' }
            ]}
          />
        </Field>
        <Field label="SKILL.md 正文">
          <textarea
            className={`${textareaClass} font-mono text-my-xs`}
            style={{ minHeight: 'var(--my-space-192)' }}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder="Markdown 指令内容"
          />
        </Field>

        {skill && eligibleAgents.length > 0 && (
          <div className="space-y-1.5 border-t border-my-line pt-3">
            <div className="pl-0.5 text-my-xs text-my-secondary">已绑定 Agent</div>
            {eligibleAgents.map((ag) => {
              const checked = ag.skillIds.includes(skill.id)
              return (
                <label
                  key={ag.id}
                  className="flex cursor-pointer items-center gap-2 rounded-my-base border border-my-line bg-my-canvas px-2.5 py-1.5 text-my-xs transition-colors hover:bg-my-layer-1"
                >
                  <Checkbox
                    checked={checked}
                    disabled={busy}
                    ariaLabel={`绑定给 ${ag.name}`}
                    onChange={(next) => void onToggleBindAgent(skill, ag, next)}
                  />
                  <AgentAvatar avatarId={ag.avatarId} size={18} />
                  <span className="truncate text-my-primary">{ag.name}</span>
                </label>
              )
            })}
          </div>
        )}
      </div>

      <footer className="flex shrink-0 justify-end gap-2 border-t border-my-line px-4 py-3">
        <Button size="sm" variant="ghost" onClick={onClose}>关闭</Button>
        {disabledReason ? (
          <Tooltip label={disabledReason} wrap>
            <span className="inline-flex">
              <Button size="sm" variant="primary" disabled>
                {skill ? '保存' : '创建'}
              </Button>
            </span>
          </Tooltip>
        ) : (
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void save()}>
            {skill ? '保存' : '创建'}
          </Button>
        )}
      </footer>
    </aside>
  )
}
