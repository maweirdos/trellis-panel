import { existsSync } from 'node:fs'
import type { TaskExecutionWorkspace } from '@shared/task-execution-session'
import { adoptionGit as git } from './worktree-manager'

const BASELINE_GIT_ENV = {
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1',
  GIT_OPTIONAL_LOCKS: '0',
}

export const OID_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

/**
 * 统一解析任务工作树某仓库的目标分支名（单一真源）：
 * 优先采用显式绑定的 `targetBranches[key]`，其次回退到启动基线分支并去掉 `refs/remotes/<remote>/` 前缀；
 * 过滤掉 `HEAD` 与多仓虚拟标记 `multi-repo`。
 */
export function resolveTargetBranchName(
  workspace: Pick<TaskExecutionWorkspace, 'targetBranches' | 'baseBranch'>,
  key: string,
  fallback?: string,
  pinnedOverride?: Readonly<Record<string, string>> | null,
): string | null {
  const pinned = pinnedOverride === undefined ? workspace.targetBranches : pinnedOverride
  const raw = pinned && Object.hasOwn(pinned, key)
    ? pinned[key]
    : fallback?.replace(/^refs\/remotes\/[^/]+\//, '')
  const trimmed = raw?.trim()
  return trimmed && trimmed !== 'HEAD' && trimmed !== 'multi-repo' ? trimmed : null
}

export async function isAncestorCommit(
  root: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  if (!ancestor || !descendant) return false
  if (ancestor === descendant) return true
  try {
    const result = await git.text(['merge-base', '--is-ancestor', ancestor, descendant], {
      cwd: root,
      envExtra: BASELINE_GIT_ENV,
      allowedExitCodes: [1],
    })
    return result.code === 0
  } catch {
    return false
  }
}

export async function resolveRefCommit(
  root: string,
  branchName: string | null | undefined,
): Promise<string | null> {
  const trimmed = branchName?.trim()
  if (!trimmed || trimmed === 'HEAD' || trimmed === 'multi-repo') return null
  const normalized = trimmed.replace(/^refs\/remotes\/[^/]+\//, '')
  const candidates = normalized.startsWith('refs/')
    ? [`${normalized}^{commit}`]
    : [`refs/heads/${normalized}^{commit}`, `${normalized}^{commit}`]
  for (const ref of candidates) {
    try {
      const result = await git.text(['rev-parse', '--verify', '--quiet', ref], {
        cwd: root,
        envExtra: BASELINE_GIT_ENV,
        allowedExitCodes: [1],
      })
      const oid = result.stdout.trim()
      if (result.code === 0 && OID_RE.test(oid)) return oid
    } catch {
      // 尝试下一个候选引用
    }
  }
  return null
}

/**
 * 解析任务工作树相对目标分支的真实公共基准提交。
 * 当任务分支向前快进、合并或变基到目标分支最新提交时，沿 `merge-base(sourceHead, targetHead)`
 * 前移比较起点；严格禁止向后回退基准，防止目标分支历史被意外反向覆盖。
 */
export async function resolveEffectiveBase(
  root: string,
  recordedBase: string,
  sourceHead: string,
  targetHead: string | null | undefined,
): Promise<string> {
  if (!recordedBase || !sourceHead || !targetHead) return recordedBase
  if (sourceHead === recordedBase || targetHead === recordedBase) return recordedBase
  try {
    const result = await git.text(['merge-base', sourceHead, targetHead], {
      cwd: root,
      envExtra: BASELINE_GIT_ENV,
      allowedExitCodes: [1],
    })
    const mergeBase = result.stdout.trim()
    if (result.code !== 0 || !OID_RE.test(mergeBase) || mergeBase === recordedBase) {
      return recordedBase
    }
    if (await isAncestorCommit(root, recordedBase, mergeBase)) {
      return mergeBase
    }
    if (mergeBase === targetHead && !(await isAncestorCommit(root, mergeBase, recordedBase))) {
      return mergeBase
    }
  } catch {
    // 无法解析共同祖先时保守回退到原始起点
  }
  return recordedBase
}

export async function resolveEffectiveBaseForBranch(
  root: string,
  recordedBase: string,
  sourceHead: string,
  targetBranch: string | null | undefined,
): Promise<string> {
  if (!recordedBase || !sourceHead || !targetBranch || sourceHead === recordedBase) {
    return recordedBase
  }
  const targetHead = await resolveRefCommit(root, targetBranch)
  return resolveEffectiveBase(root, recordedBase, sourceHead, targetHead)
}

/**
 * 供后台交付证据收集使用：在已知工作树路径、原始起点与目标分支时解析最新有效比较起点。
 * 任一前提不满足时保守返回原始 `recordedBase`，不阻断证据收集。
 */
export async function resolveWorktreeComparisonBase(
  repoPath: string,
  recordedBase: string | undefined,
  targetBranch: string | null | undefined,
): Promise<string | undefined> {
  if (!recordedBase || !targetBranch || !OID_RE.test(recordedBase) || !existsSync(repoPath)) {
    return recordedBase
  }
  try {
    const head = (await git.text(['rev-parse', '--verify', 'HEAD'], {
      cwd: repoPath,
      envExtra: BASELINE_GIT_ENV,
    })).stdout.trim()
    if (!OID_RE.test(head) || head === recordedBase) return recordedBase
    return await resolveEffectiveBaseForBranch(repoPath, recordedBase, head, targetBranch)
  } catch {
    return recordedBase
  }
}
