import { GitWorkspaceError } from '@main/services/git-workspace/types'
import { IpcErrorCode } from '@shared/ipc-errors'
import { runGit } from './git'
import { validBranch } from './helpers'
import { canonicalDirectory } from './state'

function validateRemoteName(remote: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,249}$/.test(remote)) {
    throw new GitWorkspaceError(IpcErrorCode.InvalidArg, '远端名称无效')
  }
}

/** Keep the effective URL inside main. Only a redacted copy is suitable for review. */
export async function remoteAddress(root: string, remote: string, direction: 'push' | 'fetch'): Promise<string> {
  validateRemoteName(remote)
  const [result, helpers] = await Promise.all([
    runGit(root, ['remote', 'get-url', ...(direction === 'push' ? ['--push'] : []), '--all', remote], { allowFailure: true }),
    runGit(root, ['config', '--get-regexp', `^remote\\.${remote.replaceAll('.', '\\.')}\\.(vcs|receivepack|uploadpack)$`], { allowFailure: true }),
  ])
  if (result.code !== 0) throw new GitWorkspaceError(IpcErrorCode.NotFound, '请核对已配置的远端地址')
  const urls = result.stdout.replace(/\r?\n$/, '').split(/\r?\n/)
  if (helpers.code !== 1 || direction === 'push' && urls.length !== 1 || urls.some(url =>
    !url || url !== url.trim() || url.startsWith('-') || /[\0\r\n]|^[a-z][\w+.-]*::/i.test(url) ||
    /^[a-z][\w+.-]*:\/\//i.test(url) && !/^(?:https?|ssh|git|git\+ssh|ssh\+git|file):\/\//i.test(url))) {
    throw new GitWorkspaceError(IpcErrorCode.Denied, '远端地址不明确或使用了自定义传输，请在 IDE 中核对')
  }
  return urls[0]
}

/** Explicit network operation. Read the push destination even when fetch is a different server. */
export async function readRemoteHead(root: string, remote: string, branch: string): Promise<string | null> {
  const cwd = canonicalDirectory(root)
  await validBranch(cwd, branch)
  return readPushHead(cwd, remote, branch)
}

export async function readPushHead(cwd: string, remote: string, branch: string, reviewedAddress?: string): Promise<string | null> {
  const address = await remoteAddress(cwd, remote, 'push')
  if (reviewedAddress !== undefined && reviewedAddress !== address) {
    throw new GitWorkspaceError(IpcErrorCode.Conflict, '推送地址已变化，请重新审阅')
  }
  // A pushInsteadOf expansion can itself be a remote alias or match another insteadOf.
  const resolved = await runGit(cwd, ['ls-remote', '--get-url', '--', address], { allowFailure: true })
  if (resolved.code !== 0 || resolved.stdout.replace(/\r?\n$/, '') !== address) {
    throw new GitWorkspaceError(IpcErrorCode.Conflict, '推送地址会被再次改写，请在 IDE 中核对远端')
  }
  const ref = `refs/heads/${branch}`
  const result = await runGit(cwd, ['ls-remote', '--exit-code', '--refs', '--', address, ref], {
    network: true, allowFailure: true,
  })
  if (await remoteAddress(cwd, remote, 'push') !== address) {
    throw new GitWorkspaceError(IpcErrorCode.Conflict, '核对期间推送地址已变化，请重新审阅')
  }
  if (result.code === 2 && !result.stdout.trim()) return null
  const entries = result.stdout.split(/\r?\n/).filter(Boolean).map(line => line.split('\t'))
  const matches = entries.filter(([, name]) => name === ref)
  if (result.code !== 0 || matches.length !== 1 || matches[0].length !== 2 || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(matches[0][0])) {
    throw new GitWorkspaceError(IpcErrorCode.Io, '无法核实推送目标，请检查网络、远端分支和访问权限')
  }
  return matches[0][0]
}

/** Fetch and push can both update local tracking refs through remote.*.fetch. */
export async function validateTrackingRefs(root: string, remote: string): Promise<void> {
  validateRemoteName(remote)
  const refs = await runGit(root, ['config', '-z', '--get-all', `remote.${remote}.fetch`], { allowFailure: true })
  const unsafe = refs.stdout.split('\0').some(spec => {
    const destination = spec.split(':')[1]
    return destination && (!destination.startsWith(`refs/remotes/${remote}/`) || destination.includes('..'))
  })
  if (refs.code > 1 || unsafe) {
    throw new GitWorkspaceError(IpcErrorCode.Denied, '获取规则可能修改本地分支、标签或其他远端，请在 IDE 中核对')
  }
}
