import { FolderGit2, FolderOpen, FolderPlus, Plus, Star, Terminal, Unlink } from 'lucide-react'
import { useContext, type JSX } from 'react'
import { cruxSpaceContextApi, useSpaceGitRepos } from '@/crux/git/space-git-repos'
import { useCrux } from '@/crux/store'
import { Field, inputClass, textareaClass, Select } from '@/crux/ui'
import { projectRootKey } from '@/my/navigation'
import { Button, Checkbox, EmptyState } from '@/my/ui'
import type { SpaceRepoBinding } from '@shared/space-context'
import type { TeamCodeResource, TeamSpaceResourceLink } from '@shared/team-code-resources'
import { WorkspaceHostContext } from '@workspace/workspace-host'
import { ResourceLoadState, ResourceRecovery, ResourceSummary } from './ResourceControls'
import { useResourceCommands, useResourceDraft, useResourceList, useResourceOwner, useResourceSurfaceKey } from './resource-state'

type Editor = { resource: TeamCodeResource | null; epoch: string; name: string; purpose: string; moduleDescription: string; provider: TeamCodeResource['source']['provider']; repositoryId: string; repositoryUrl: string; disabled: boolean }
type Links = { base: TeamSpaceResourceLink; epoch: string; resourceIds: string[]; defaultResourceId: string | null }

export function SpaceCodeResources({ spaceId }: { spaceId: string }): JSX.Element {
  const key = useResourceSurfaceKey(spaceId)
  return <SpaceResources key={key} spaceId={spaceId} />
}

function LocalRepoRow({
  repo,
  isDefault,
  readonly,
  onOpenTerminal,
  onSetDefault,
  onUnbind
}: {
  repo: SpaceRepoBinding
  isDefault: boolean
  readonly: boolean
  onOpenTerminal?: () => void
  onSetDefault: () => void
  onUnbind: () => void
}): JSX.Element {
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-3 py-2.5">
      <FolderGit2 size={15} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="my-item-title truncate">{repo.name}</span>
          {repo.defaultBranch && (
            <span className="my-chip font-mono text-my-secondary">{repo.defaultBranch}</span>
          )}
          {isDefault && (
            <span className="my-chip inline-flex items-center gap-1 text-my-secondary">
              <Star size={10} aria-hidden="true" />
              空间默认
            </span>
          )}
        </div>
        <div className="truncate font-mono text-my-xs text-my-tertiary" title={repo.path}>
          {repo.path}
        </div>
      </div>
      {(!readonly || onOpenTerminal) && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {onOpenTerminal && (
            <Button size="sm" variant="ghost" onClick={onOpenTerminal}>
              <Terminal size={13} aria-hidden="true" />
              终端
            </Button>
          )}
          {!readonly && !isDefault && (
            <Button size="sm" variant="ghost" onClick={onSetDefault}>
              设为默认
            </Button>
          )}
          {!readonly && (
            <Button size="sm" variant="ghost" onClick={onUnbind}>
              <Unlink size={13} aria-hidden="true" />
              解绑
            </Button>
          )}
        </div>
      )}
    </li>
  )
}

function SpaceResources({ spaceId }: { spaceId: string }): JSX.Element {
  const owner = useResourceOwner(spaceId)
  const { openTerminal } = useContext(WorkspaceHostContext)
  const archived = useCrux((state) => Boolean(state.snapshot?.spaces.find((space) => space.id === spaceId)?.archived))
  const spaceRepos = useSpaceGitRepos(spaceId)
  const hasDesktopContext = Boolean(cruxSpaceContextApi())

  const resources = useResourceList(owner, spaceId)
  // Managers need the project catalogue to add resources not yet associated with this space.
  const catalogue = useResourceList(owner, undefined, Boolean(resources.page?.canManage))
  const [editor, setEditor] = useResourceDraft<Editor | null>(owner, 'editor', null)
  const [links, setLinks] = useResourceDraft<Links | null>(owner, 'links', null)
  const commands = useResourceCommands(owner, (reply, original) => {
    if (original && reply.result.kind === 'setSpaceResources' && reply.result.spaceId === spaceId) setLinks(null)
    if (original && ['create', 'update'].includes(reply.result.kind)) setEditor(null)
  }, () => { void resources.load(); void catalogue.load() })

  const local = owner.context.state === 'local'
  const canManage = resources.page?.canManage && owner.context.canManage && !archived && owner.context.state === 'connected'
  const locked = commands.busy || Boolean(commands.intent) || !canManage || Boolean(resources.error || catalogue.error) || resources.loading || catalogue.loading
  const all = catalogue.page?.items ?? resources.page?.items ?? []
  const currentLinks = resources.page?.spaceResources
  const displayedLinks = links?.resourceIds ?? currentLinks?.resourceIds ?? []
  const defaultId = links ? links.defaultResourceId : currentLinks?.defaultResourceId
  const linkStale = Boolean(links && (links.epoch !== resources.page?.epoch || links.base.revision !== currentLinks?.revision))
  const editorStale = Boolean(editor?.resource && all.find((item) => item.resourceId === editor.resource?.resourceId)?.revision !== editor.resource.revision || editor && editor.epoch !== resources.page?.epoch)

  const defaultRepoKey = projectRootKey(spaceRepos.defaultRepoPath)
  const mappedByResourceId = new Map<string, SpaceRepoBinding>()
  for (const repo of spaceRepos.boundRepos) {
    if (repo.codeResourceId) mappedByResourceId.set(repo.codeResourceId, repo)
  }
  const unmappedLocalRepos = spaceRepos.boundRepos.filter((repo) => !repo.codeResourceId)

  const edit = (resource: TeamCodeResource | null): void => {
    if (!canManage || !resources.page) return
    setEditor({ resource, epoch: resources.page.epoch, name: resource?.name ?? '', purpose: resource?.purpose ?? '', moduleDescription: resource?.moduleDescription ?? '', provider: resource?.source.provider ?? 'git', repositoryId: resource?.source.repositoryId ?? '', repositoryUrl: resource?.source.repositoryUrl ?? '', disabled: resource?.disabled ?? false })
  }
  const changeLinks = (resourceIds: string[], defaultResourceId: string | null): void => {
    if (locked || !currentLinks || !resources.page) return
    setLinks({ base: links?.base ?? currentLinks, epoch: links?.epoch ?? resources.page.epoch, resourceIds, defaultResourceId })
  }
  const saveResource = (): void => {
    if (!editor || locked || editorStale) return
    commands.submit((commandId) => editor.resource
      ? { kind: 'update', commandId, expectedEpoch: editor.epoch, expectedRevision: editor.resource.revision, resourceId: editor.resource.resourceId, name: editor.name, purpose: editor.purpose, moduleDescription: editor.moduleDescription, disabled: editor.disabled }
      : { kind: 'create', commandId, expectedEpoch: editor.epoch, expectedRevision: 0, resourceId: crypto.randomUUID(), name: editor.name, purpose: editor.purpose, moduleDescription: editor.moduleDescription, source: { provider: editor.provider, repositoryId: editor.repositoryId, repositoryUrl: editor.repositoryUrl } })
  }

  return (
    <section className="my-card min-w-0 shrink-0 space-y-3 p-4" aria-label="代码仓库">
      <header className="flex flex-wrap items-center gap-2">
        <FolderGit2 size={16} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
        <h3 className="flex-1 text-my-sm font-medium text-my-primary">
          代码仓库
          {local && spaceRepos.boundRepos.length > 0 && (
            <span className="ml-1.5 text-my-xs font-normal tabular-nums text-my-tertiary">
              {spaceRepos.boundRepos.length}
            </span>
          )}
        </h3>
        {local ? (
          hasDesktopContext && !archived && (
            <Button
              size="sm"
              variant="soft"
              disabled={spaceRepos.picking}
              onClick={() => void spaceRepos.pickAndAddRepo()}
            >
              <FolderPlus size={14} aria-hidden="true" />
              {spaceRepos.picking ? '选择中…' : '绑定仓库'}
            </Button>
          )
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            {hasDesktopContext && !archived && (
              <Button
                size="sm"
                variant="ghost"
                disabled={spaceRepos.picking}
                onClick={() => void spaceRepos.pickAndAddRepo()}
              >
                <FolderPlus size={14} aria-hidden="true" />
                绑定本地仓库
              </Button>
            )}
            {canManage && (
              <Button size="sm" variant="soft" disabled={locked || Boolean(editor)} onClick={() => edit(null)}>
                <Plus size={14} aria-hidden="true" />
                新建资源
              </Button>
            )}
          </div>
        )}
      </header>

      {spaceRepos.pickError && (
        <p role="alert" className="text-my-xs text-my-danger-text">{spaceRepos.pickError}</p>
      )}

      {local ? (
        !hasDesktopContext ? (
          <EmptyState size="compact" icon={<FolderGit2 size={18} />} title="仅桌面端支持绑定本地仓库" />
        ) : spaceRepos.loaded && spaceRepos.boundRepos.length === 0 ? (
          <EmptyState
            size="compact"
            icon={<FolderGit2 size={18} />}
            title="暂无绑定仓库"
            action={
              !archived ? (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={spaceRepos.picking}
                  onClick={() => void spaceRepos.pickAndAddRepo()}
                >
                  <FolderPlus size={14} aria-hidden="true" />
                  {spaceRepos.picking ? '选择中…' : '绑定仓库'}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <ul className="divide-y divide-my-line">
            {spaceRepos.boundRepos.map((repo) => (
              <LocalRepoRow
                key={repo.id}
                repo={repo}
                isDefault={Boolean(defaultRepoKey && projectRootKey(repo.path) === defaultRepoKey)}
                readonly={archived}
                onOpenTerminal={openTerminal ? () => openTerminal({ cwd: repo.path, label: repo.name, source: 'code-resources' }) : undefined}
                onSetDefault={() => void spaceRepos.setDefaultRepo(repo.path)}
                onUnbind={() => void spaceRepos.removePinnedRepo(repo.path)}
              />
            ))}
          </ul>
        )
      ) : !owner.bridge ? (
        <p className="text-my-xs text-my-secondary">当前客户端不支持团队代码资源</p>
      ) : (
        <>
          <ResourceLoadState
            loading={resources.loading || Boolean(canManage && catalogue.loading)}
            error={resources.error || (canManage ? catalogue.error : '')}
            refresh={() => { void resources.load(); if (canManage) void catalogue.load(); void commands.refreshPending(); void spaceRepos.refresh() }}
          />
          {resources.page && !canManage && (
            <p className="text-my-xs text-my-tertiary">{archived ? '已归档 · 只读' : '只读'}</p>
          )}
          {resources.page && (canManage ? all : resources.page.items).length === 0 && (
            <EmptyState size="compact" title="暂无代码资源" />
          )}
          <ul className="divide-y divide-my-line">
            {(canManage ? all : resources.page?.items ?? []).map((resource) => {
              const mapped = mappedByResourceId.get(resource.resourceId)
              const isMappedDefault = Boolean(mapped && defaultRepoKey && projectRootKey(mapped.path) === defaultRepoKey)
              return (
                <li key={resource.resourceId} className="flex min-w-0 flex-col gap-2 py-3">
                  <div className="flex min-w-0 flex-wrap items-start gap-3">
                    {canManage && (
                      <div className="mt-0.5">
                        <Checkbox
                          ariaLabel={`关联 ${resource.name}`}
                          disabled={locked || resource.disabled && !displayedLinks.includes(resource.resourceId) || displayedLinks.length >= 64 && !displayedLinks.includes(resource.resourceId)}
                          checked={displayedLinks.includes(resource.resourceId)}
                          onChange={(checked) => changeLinks(checked ? [...displayedLinks, resource.resourceId] : displayedLinks.filter((id) => id !== resource.resourceId), !checked && defaultId === resource.resourceId ? null : defaultId ?? null)}
                        />
                      </div>
                    )}
                    <div className="min-w-0 flex-1"><ResourceSummary resource={resource} /></div>
                    <div className="flex flex-wrap items-center gap-2">
                      {defaultId === resource.resourceId && <span className="my-chip text-my-secondary">空间默认</span>}
                      {canManage && (
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={locked || resource.disabled || !displayedLinks.includes(resource.resourceId)}
                            onClick={() => changeLinks(displayedLinks, defaultId === resource.resourceId ? null : resource.resourceId)}
                          >
                            {defaultId === resource.resourceId ? '取消默认' : '设为默认'}
                          </Button>
                          <Button size="sm" variant="ghost" disabled={locked || Boolean(editor)} onClick={() => edit(resource)}>
                            编辑
                          </Button>
                        </>
                      )}
                    </div>
                  </div>

                  {hasDesktopContext && (
                    <div className="flex flex-wrap items-center gap-2 rounded-my-base bg-my-layer-1 px-3 py-1.5 text-my-xs">
                      <FolderOpen size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                      {mapped ? (
                        <>
                          <span className="min-w-0 flex-1 truncate font-mono text-my-secondary" title={mapped.path}>
                            {mapped.path}
                          </span>
                          {mapped.defaultBranch && (
                            <span className="my-chip font-mono text-my-secondary">{mapped.defaultBranch}</span>
                          )}
                          {isMappedDefault ? (
                            <span className="my-chip inline-flex items-center gap-1 text-my-secondary">
                              <Star size={10} aria-hidden="true" />
                              本机默认
                            </span>
                          ) : !archived && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => void spaceRepos.setDefaultRepo(mapped.path)}
                            >
                              设为默认
                            </Button>
                          )}
                          {openTerminal && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => openTerminal({ cwd: mapped.path, label: resource.name, source: 'code-resources' })}
                            >
                              <Terminal size={12} aria-hidden="true" />
                              终端
                            </Button>
                          )}
                          {!archived && (
                            <>
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={spaceRepos.picking}
                                onClick={() => void spaceRepos.pickAndBindForResource({ codeResourceId: resource.resourceId, name: resource.name })}
                              >
                                更换目录
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => void spaceRepos.removePinnedRepo(mapped.path)}
                              >
                                <Unlink size={12} aria-hidden="true" />
                                解绑
                              </Button>
                            </>
                          )}
                        </>
                      ) : (
                        <>
                          <span className="flex-1 text-my-tertiary">未绑定本机目录</span>
                          {!archived && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={spaceRepos.picking}
                              onClick={() => void spaceRepos.pickAndBindForResource({
                                codeResourceId: resource.resourceId,
                                name: resource.name,
                                setAsDefault: spaceRepos.boundRepos.length === 0
                              })}
                            >
                              <FolderPlus size={13} aria-hidden="true" />
                              绑定本地目录
                            </Button>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
          {(canManage ? catalogue.page : resources.page)?.hasMore && (
            <Button size="sm" variant="ghost" disabled={canManage ? catalogue.loading : resources.loading} onClick={() => void (canManage ? catalogue.load(true) : resources.load(true))}>
              加载更多
            </Button>
          )}
          {links && (
            <div className="space-y-2 border-t border-my-line pt-3">
              <p className="text-my-xs tabular-nums text-my-secondary">待保存关联 · {links.resourceIds.length} / 64</p>
              {linkStale && <p role="alert" className="text-my-xs text-my-warning-text">空间关联已更新，请核对后再保存。</p>}
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="primary" disabled={locked || linkStale} onClick={() => commands.submit((commandId) => ({ kind: 'setSpaceResources', commandId, expectedEpoch: links.epoch, expectedRevision: links.base.revision, spaceId, resourceIds: links.resourceIds, defaultResourceId: links.defaultResourceId }))}>
                  保存空间关联
                </Button>
                {linkStale && currentLinks && resources.page && (
                  <Button size="sm" variant="outline" disabled={locked} onClick={() => setLinks({ ...links, base: currentLinks, epoch: resources.page?.epoch ?? links.epoch })}>
                    保留草稿并同步版本
                  </Button>
                )}
                <Button size="sm" variant="ghost" disabled={locked} onClick={() => setLinks(null)}>取消</Button>
              </div>
            </div>
          )}
          {editor && (
            <form aria-label={editor.resource ? '编辑代码资源' : '新建代码资源'} className="block space-y-3 border-t border-my-line pt-3" onSubmit={(event) => { event.preventDefault(); saveResource() }}>
              <fieldset disabled={locked} className="block min-w-0 space-y-3">
                <Field label="资源名称"><input aria-label="资源名称" className={inputClass} required maxLength={120} value={editor.name} onChange={(event) => setEditor({ ...editor, name: event.target.value })} /></Field>
                <Field label="用途"><input aria-label="用途" className={inputClass} required maxLength={1000} value={editor.purpose} onChange={(event) => setEditor({ ...editor, purpose: event.target.value })} /></Field>
                <Field label="模块说明"><textarea aria-label="模块说明" className={textareaClass} required rows={3} maxLength={2000} value={editor.moduleDescription} onChange={(event) => setEditor({ ...editor, moduleDescription: event.target.value.replace(/[\r\n]/g, ' ') })} /></Field>
                {editor.resource ? (
                  <>
                    <ResourceSummary resource={editor.resource} />
                    <label className="flex cursor-pointer items-center gap-2 text-my-sm text-my-secondary">
                      <Checkbox checked={editor.disabled} ariaLabel="停用此资源" onChange={(disabled) => setEditor({ ...editor, disabled })} />
                      <span>停用此资源</span>
                    </label>
                    {editor.disabled && <p className="text-my-xs text-my-warning-text">停用后已有任务引用将显示失效。</p>}
                  </>
                ) : (
                  <>
                    <Field label="仓库服务"><Select ariaLabel="仓库服务" value={editor.provider} onChange={(value) => setEditor({ ...editor, provider: value as Editor['provider'] })} options={['git', 'github', 'gitlab', 'azure-devops', 'other']} /></Field>
                    <Field label="仓库标识"><input aria-label="仓库标识" className={inputClass} required maxLength={256} placeholder="organization/repository" value={editor.repositoryId} onChange={(event) => setEditor({ ...editor, repositoryId: event.target.value })} /></Field>
                    <Field label="仓库地址"><input aria-label="仓库地址" className={inputClass} required maxLength={2048} placeholder="https://git.example.com/team/repository.git" value={editor.repositoryUrl} onChange={(event) => setEditor({ ...editor, repositoryUrl: event.target.value })} /></Field>
                  </>
                )}
              </fieldset>
              {editorStale && <p role="alert" className="text-my-xs text-my-warning-text">资源已更新，请核对当前版本。</p>}
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="primary" onClick={saveResource} disabled={locked || editorStale}>
                  {commands.busy ? '保存中…' : editor.resource ? '保存' : '创建资源'}
                </Button>
                {editorStale && (
                  <Button size="sm" variant="outline" disabled={locked} onClick={() => { const current = all.find((item) => item.resourceId === editor.resource?.resourceId); if (current && resources.page) setEditor({ ...editor, resource: current, epoch: resources.page.epoch }) }}>
                    保留草稿并同步版本
                  </Button>
                )}
                <Button size="sm" variant="ghost" disabled={locked} onClick={() => setEditor(null)}>取消</Button>
              </div>
            </form>
          )}
          <ResourceRecovery commands={commands} />

          {hasDesktopContext && unmappedLocalRepos.length > 0 && (
            <div className="space-y-1 border-t border-my-line pt-3">
              <div className="text-my-xs font-medium text-my-secondary">其他本机绑定仓库</div>
              <ul className="divide-y divide-my-line">
                {unmappedLocalRepos.map((repo) => (
                  <LocalRepoRow
                    key={repo.id}
                    repo={repo}
                    isDefault={Boolean(defaultRepoKey && projectRootKey(repo.path) === defaultRepoKey)}
                    readonly={archived}
                    onOpenTerminal={openTerminal ? () => openTerminal({ cwd: repo.path, label: repo.name, source: 'code-resources' }) : undefined}
                    onSetDefault={() => void spaceRepos.setDefaultRepo(repo.path)}
                    onUnbind={() => void spaceRepos.removePinnedRepo(repo.path)}
                  />
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  )
}
