import { z } from 'zod'
import type {
  TaskExecutionExternalRef,
  TaskExecutionRepoInspection,
} from './task-execution-session'

export const fixVersionDetailsSchema = z.array(z.strictObject({
  id: z.string().min(1).max(160).optional(),
  name: z.string().min(1).max(256),
  archived: z.boolean().optional(),
})).max(50)

export type FixVersion = z.infer<typeof fixVersionDetailsSchema>[number]

const branch = z.string().min(1).max(1024).refine(value =>
  !value.startsWith('-') && !value.startsWith('refs/') && !value.endsWith('.') &&
  !value.includes('..') && !value.includes('@{') && !/[\p{Cc} ~^:?*[\\]/u.test(value) &&
  value.split('/').every(segment => segment && !segment.startsWith('.') && !segment.endsWith('.lock')))

export const launchMemberSchema = z.strictObject({
  relPath: z.string().min(1).max(4096),
  repoIdentity: z.string().min(1),
  baseBranch: branch.optional(),
  targetBranch: branch.optional(),
  remote: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,249}$/).optional(),
  fetchRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
})
export type LaunchMember = z.infer<typeof launchMemberSchema>

export const inspectedBranches = {
  remoteBranches: z.array(z.string()).optional(),
  remotes: z.array(z.object({ name: z.string(), revision: z.string() })).optional(),
  checkedAt: z.number().int().nonnegative().optional(),
}

export function launchRepositories(repo: TaskExecutionRepoInspection) {
  return [
    ...(repo.isGit ? [{ ...repo, relPath: '.' }] : []),
    ...(repo.childRepos ?? []),
  ]
}

export type LaunchRepository = ReturnType<typeof launchRepositories>[number]

export function localBranchNames(repo: LaunchRepository): string[] {
  const names = repo.branches ?? []
  return repo.currentBranch && !names.includes(repo.currentBranch) ? [repo.currentBranch, ...names] : names
}

export function targetNames(repo: LaunchRepository): string[] {
  return [...new Set([...localBranchNames(repo), ...(repo.remoteBranches ?? []).map(name => name.slice(name.indexOf('/') + 1))])]
}

export function matchingTargets(repo: LaunchRepository, version: string): string[] {
  return targetNames(repo).filter(name => name === version || name === `release/${version}`)
}

export function conflictsWithRelease(branch: string | undefined, version: string): boolean {
  return Boolean(branch?.startsWith('release/') && branch !== version && branch !== `release/${version}`)
}

export function selectedFixVersion(ref?: TaskExecutionExternalRef): FixVersion | undefined {
  if (ref?.providerId !== 'jira' || !ref.projectId) return
  const versions = ref.fixVersionDetails ?? []
  const candidates = ref.selectedFixVersionId
    ? versions.filter(item => item.id === ref.selectedFixVersionId)
    : versions
  if (candidates.length === 1 && candidates[0].id && !candidates[0].archived) return candidates[0]
}

export function businessRepositories(repo: TaskExecutionRepoInspection): LaunchRepository[] {
  return repo.childRepos?.length ? repo.childRepos : launchRepositories(repo)
}

export function versionBranches(repo: LaunchRepository, version: FixVersion, versions: FixVersion[]): string[] {
  const mapped = matchingTargets(repo, version.name)
  if (mapped.length) return mapped
  return targetNames(repo).filter(name => !name.startsWith('release/') && !versions.some(item => item.name === name))
}

export function additionalTargetProblem(
  ref: TaskExecutionExternalRef | undefined, repo: TaskExecutionRepoInspection,
  primary: Record<string, string>, onlyVersion?: string,
): string | undefined {
  if (!ref?.additionalFixTargets?.length) return
  const versions = ref.fixVersionDetails ?? []
  const main = ref.selectedFixVersionId
  const members = businessRepositories(repo)
  if (!main || !selectedFixVersion(ref) || !members.length) return '请先选择主修复版本和仓库。'
  const ids = new Set([main])
  const branches = new Set(Object.entries(primary).map(([key, value]) => JSON.stringify([key, value])))
  for (const { versionId, targetBranches } of ref.additionalFixTargets) {
    const matches = versions.filter(item => item.id === versionId)
    const version = matches[0]
    if (ids.has(versionId) || matches.length !== 1 || version.archived) return '修复版本重复或失效，请重新选择。'
    ids.add(versionId)
    if (Object.keys(targetBranches).length !== members.length) return `请核对 ${version.name} 的仓库范围。`
    for (const member of members) {
      const key = member.relPath
      const target = Object.hasOwn(targetBranches, key) ? targetBranches[key] : undefined
      const identity = JSON.stringify([key, target])
      if (!target || !Object.hasOwn(primary, key) || branches.has(identity) ||
          ((!onlyVersion || onlyVersion === versionId) && !versionBranches(member, version, versions).includes(target))) {
        return `请核对 ${member.repoName} 的 ${version.name} 目标分支。`
      }
      branches.add(identity)
    }
  }
}
