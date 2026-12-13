import { resolve } from 'node:path'
import { codeRepositoryIdentity } from '../../../../shared/code-repository-identity'
import type { TeamTaskDevelopmentContext } from '../../../../shared/team-task-development'
import { DaemonError } from '../../../platform/errors'
import { cruxWorkProjectIdentity } from '../../../services/crux/work-project'
import { ensureNoActiveWorktreeFilters } from '../../../services/git-filter-safety'
import { checkedGit } from '../../../services/git-readonly-reader'
import { assertTeamRepository } from '../../../services/model-collaboration/team-source'
import { checkedDirectory, pathKey } from '../../../services/private-conversations/files'
import { assertGitLocation } from './workspaces-git'

function changed(): never {
  throw new DaemonError('E_DENIED', '原协作的 Git 工作副本、分支或代码资源已经变化，请重新核对。')
}

async function checkout(root: string) {
  const result = await checkedGit(root, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir',
    'HEAD', '--symbolic-full-name', 'HEAD'])
  const parts = result.out.trimEnd().split(/\r?\n/)
  if (parts.length !== 5 || parts.some(part => !part) || pathKey(resolve(parts[0])) !== pathKey(root)) changed()
  const [directory, git, common] = parts.slice(0, 3).map(path => cruxWorkProjectIdentity(checkedDirectory(resolve(path))))
  return { gitDirectory: resolve(parts[1]), identity: JSON.stringify([directory, git, common, parts[3], parts[4]]) }
}

async function remoteIdentity(root: string, remote: string): Promise<string | null> {
  const result = await checkedGit(root, ['remote', 'get-url', '--', remote])
  return codeRepositoryIdentity(result.out.replace(/\r?\n$/, ''))
}

export async function bindTeamRepository(cwd: string, context: TeamTaskDevelopmentContext): Promise<() => Promise<void>> {
  const resource = context.codeResource.resource
  if (!resource) return async () => {}
  const root = checkedDirectory(cwd)
  await assertTeamRepository(root, context)
  const expected = codeRepositoryIdentity(resource.source.repositoryUrl)
  if (!expected) changed()
  try {
    const [initial, names] = await Promise.all([checkout(root), checkedGit(root, ['remote'])])
    for (const name of names.out.trimEnd().split(/\r?\n/)) {
      if (!name || await remoteIdentity(root, name) !== expected) continue
      return async () => {
        try {
          assertGitLocation(root)
          const [current, remote] = await Promise.all([
            checkout(root), remoteIdentity(root, name),
            ensureNoActiveWorktreeFilters(root, { gitDirectory: initial.gitDirectory, includeUntracked: true }),
          ])
          if (current.identity !== initial.identity || remote !== expected) changed()
        } catch { changed() }
      }
    }
  } catch { changed() }
  changed()
}
