import { Check, FolderGit2, FolderPlus, LoaderCircle } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState, type JSX } from 'react'
import { hasIpc } from '@/api'
import { taskExecutionApi } from '@/crux/execution/api'
import { useSpaceGitRepos } from '@/crux/git/space-git-repos'
import { projectRootKey } from '@/my/navigation'
import { DisclosureGrid, useRetainedValue } from '@/my/ui'
import { folderBaseName } from './space-utils'

export interface DirectoryBindingStepProps {
  mode: 'personal' | 'team-repo'
  spaceId: string | null
  spaceName: string
  organizationName: string
  candidatePersonalDirs: readonly string[]
  selectedPersonalDir: string | null
  selectedSpaceRepo: string | null
  busy: boolean
  onSelectPersonalDir: (dir: string | null) => void
  onPickPersonalDir: () => Promise<void>
  onSelectSpaceRepo: (repoPath: string | null) => void
  onSpaceCandidatesChange?: (paths: readonly string[]) => void
  onBusyChange: (busy: boolean) => void
}

export function DirectoryBindingStep({
  mode,
  spaceId,
  spaceName,
  organizationName,
  candidatePersonalDirs,
  selectedPersonalDir,
  selectedSpaceRepo,
  busy,
  onSelectPersonalDir,
  onPickPersonalDir,
  onSelectSpaceRepo,
  onSpaceCandidatesChange,
  onBusyChange
}: DirectoryBindingStepProps): JSX.Element {
  const spaceGit = useSpaceGitRepos(mode === 'team-repo' ? spaceId : null)
  const [inspectingPath, setInspectingPath] = useState<string | null>(null)
  const [repoError, setRepoError] = useState<string | null>(null)

  const repoCandidates = useMemo(
    () => spaceGit.choices.filter((choice) => choice.kind !== 'worktree').slice(0, 3),
    [spaceGit.choices]
  )

  useEffect(() => {
    if (mode !== 'team-repo') return
    onSpaceCandidatesChange?.(repoCandidates.map((item) => item.path))
  }, [mode, repoCandidates, onSpaceCandidatesChange])

  // Auto-select ONLY if this space already has an explicitly bound/remembered repo.
  useEffect(() => {
    if (mode !== 'team-repo' || selectedSpaceRepo) return
    const explicit = repoCandidates.find((item) => item.kind === 'pinned' || item.kind === 'space-repo')
    if (explicit) onSelectSpaceRepo(explicit.path)
  }, [mode, repoCandidates, selectedSpaceRepo, onSelectSpaceRepo])

  const localBusy = spaceGit.picking || inspectingPath !== null
  useEffect(() => {
    onBusyChange(localBusy)
  }, [localBusy, onBusyChange])

  const chooseSpaceCandidate = useCallback(async (dirPath: string, trustedGit: boolean): Promise<void> => {
    if (busy || localBusy) return
    setRepoError(null)
    if (selectedSpaceRepo?.toLowerCase() === dirPath.toLowerCase()) {
      onSelectSpaceRepo(null)
      return
    }
    const bridge = taskExecutionApi()
    if (trustedGit || !bridge) {
      onSelectSpaceRepo(dirPath)
      return
    }
    setInspectingPath(dirPath)
    try {
      const reply = await bridge.inspectRepo(dirPath)
      if (!reply.ok) {
        setRepoError(reply.error)
        return
      }
      if (!reply.data.isGit && !(reply.data.childRepos && reply.data.childRepos.length > 0)) {
        setRepoError(`「${folderBaseName(dirPath)}」不是 Git 仓库，请选择包含 .git 的代码目录。`)
        return
      }
      onSelectSpaceRepo(reply.data.repoRoot)
    } catch (cause) {
      setRepoError(cause instanceof Error ? cause.message : '无法检验该目录的 Git 信息。')
    } finally {
      setInspectingPath(null)
    }
  }, [busy, localBusy, onSelectSpaceRepo, selectedSpaceRepo])

  const pickSpaceGitRepo = useCallback(async (): Promise<void> => {
    if (busy || localBusy) return
    setRepoError(null)
    const picked = await spaceGit.pickAndAddRepo()
    if (picked) {
      onSelectSpaceRepo(picked)
    }
  }, [busy, localBusy, onSelectSpaceRepo, spaceGit])

  const activeError = repoError || spaceGit.pickError
  const visibleError = useRetainedValue(activeError)

  if (mode === 'team-repo') {
    return (
      <div className="ob-step-block" key="step-dir-team">
        <div className="ob-sec-kicker">
          <span>{organizationName} · {spaceName}</span>
        </div>
        <h1 className="ob-step-title">关联 Git 仓库</h1>

        <DisclosureGrid open={Boolean(activeError)}>
          <div role="alert" className="ob-error-banner">
            <p>{visibleError}</p>
          </div>
        </DisclosureGrid>

        <div className="ob-hairline-list has-top-rule" role="radiogroup" aria-label="空间 Git 仓库">
          {repoCandidates.map((choice) => {
            const checked = selectedSpaceRepo?.toLowerCase() === choice.path.toLowerCase()
            const inspecting = inspectingPath?.toLowerCase() === choice.path.toLowerCase()
            const trusted = choice.kind === 'pinned' || choice.kind === 'space-repo'
            return (
              <div
                key={choice.path}
                className={`ob-hl-row is-click${checked ? ' is-selected' : ''}`}
                role="radio"
                tabIndex={0}
                aria-checked={checked}
                onClick={() => void chooseSpaceCandidate(choice.path, trusted)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    void chooseSpaceCandidate(choice.path, trusted)
                  }
                }}
              >
                <span className={`ob-chk-box${checked ? ' is-on' : ''}`} aria-hidden="true">
                  {inspecting
                    ? <LoaderCircle size={11} className="motion-safe:animate-spin" />
                    : checked && <Check className="my-check-draw" size={11} strokeWidth={2.5} />}
                </span>
                <div className="ob-r-copy">
                  <div className="ob-r-title-row">
                    <span className="ob-r-title">{folderBaseName(choice.path)}</span>
                    <span className="ob-def-badge">{choice.sourceLabel}</span>
                  </div>
                  <div className="ob-r-mono" title={choice.path}>{choice.path}</div>
                </div>
              </div>
            )
          })}

          <div
            className={`ob-hl-row is-click${selectedSpaceRepo === null ? ' is-selected' : ''}`}
            role="radio"
            tabIndex={0}
            aria-checked={selectedSpaceRepo === null}
            onClick={() => { setRepoError(null); onSelectSpaceRepo(null) }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                setRepoError(null)
                onSelectSpaceRepo(null)
              }
            }}
          >
            <span className={`ob-chk-box${selectedSpaceRepo === null ? ' is-on' : ''}`} aria-hidden="true">
              {selectedSpaceRepo === null && <Check className="my-check-draw" size={11} strokeWidth={2.5} />}
            </span>
            <div className="ob-r-copy">
              <div className="ob-r-title">暂不绑定</div>
            </div>
          </div>
        </div>

        {hasIpc && (
          <button
            type="button"
            className="ob-more-toggle"
            disabled={busy || localBusy}
            onClick={() => void pickSpaceGitRepo()}
          >
            {spaceGit.picking ? <LoaderCircle size={14} className="motion-safe:animate-spin" /> : <FolderGit2 size={14} aria-hidden="true" />}
            <span>选择本机 Git 仓库</span>
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="ob-step-block" key="step-dir-personal">
      <div className="ob-sec-kicker">
        <span>个人工作台</span>
      </div>
      <h1 className="ob-step-title">工作目录</h1>

      <div className="ob-hairline-list has-top-rule" role="radiogroup" aria-label="个人对话目录">
        <div
          className={`ob-hl-row is-click${selectedPersonalDir === null ? ' is-selected' : ''}`}
          role="radio"
          tabIndex={0}
          aria-checked={selectedPersonalDir === null}
          onClick={() => onSelectPersonalDir(null)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              onSelectPersonalDir(null)
            }
          }}
        >
          <span className={`ob-chk-box${selectedPersonalDir === null ? ' is-on' : ''}`} aria-hidden="true">
            {selectedPersonalDir === null && <Check className="my-check-draw" size={11} strokeWidth={2.5} />}
          </span>
          <div className="ob-r-copy">
            <div className="ob-r-title">默认托管目录</div>
          </div>
        </div>

        {candidatePersonalDirs.map((dir) => {
          const checked = projectRootKey(selectedPersonalDir) === projectRootKey(dir)
          return (
            <div
              key={dir}
              className={`ob-hl-row is-click${checked ? ' is-selected' : ''}`}
              role="radio"
              tabIndex={0}
              aria-checked={checked}
              onClick={() => onSelectPersonalDir(dir)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  onSelectPersonalDir(dir)
                }
              }}
            >
              <span className={`ob-chk-box${checked ? ' is-on' : ''}`} aria-hidden="true">
                  {checked && <Check className="my-check-draw" size={11} strokeWidth={2.5} />}
              </span>
              <div className="ob-r-copy">
                <div className="ob-r-title">{folderBaseName(dir)}</div>
                <div className="ob-r-mono" title={dir}>{dir}</div>
              </div>
            </div>
          )
        })}
      </div>

      {hasIpc && (
        <button
          type="button"
          className="ob-more-toggle"
          disabled={busy || localBusy}
          onClick={() => void onPickPersonalDir()}
        >
          <FolderPlus size={14} aria-hidden="true" />
          <span>选择其他本机目录</span>
        </button>
      )}
    </div>
  )
}
