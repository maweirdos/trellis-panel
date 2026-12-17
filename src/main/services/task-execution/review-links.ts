import { launchMemberSchema } from '../../../shared/task-launch-branches'

const branch = launchMemberSchema.shape.baseBranch.unwrap().refine(name => name !== 'HEAD' && !/\p{Cs}/u.test(name))

function repository(remote: string) {
  // Git's SCP syntax has no URL scheme. SSH ports belong to Git, not the web UI.
  const scp = /^git@([a-z0-9.-]+):\/?([^/].*)$/i.exec(remote)
  const raw = scp ? `ssh://git@${scp[1]}/${scp[2]}` : remote
  const match = /^(?:https?|ssh|git):\/\/[^/]+(\/.*)$/i.exec(raw)
  if (!match || /[\s\\?#\p{Cc}]/u.test(raw)) return
  const path = match[1].replace(/\/$/, '').replace(/\.git$/, '')
  const segments = path.slice(1).split('/')
  if (segments.length < 2 || segments.some(part => !/^[\w-][\w.-]*$/.test(part) || part === '-')) return

  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return
  }
  if (!url.hostname || url.hostname.includes('%')) return
  const ssh = url.protocol === 'ssh:'
  let host = url.hostname.toLowerCase()
  if (ssh && host === 'ssh.github.com') host = 'github.com'
  if (ssh && host === 'altssh.gitlab.com') host = 'gitlab.com'
  const port = url.protocol === 'https:' || url.protocol === 'http:' ? url.port : ''
  const origin = `https://${host}${port ? `:${port}` : ''}`
  const github = host === 'github.com'
  if (github && segments.length !== 2) return
  const gitlab = host === 'gitlab' || host.startsWith('gitlab.')
  return { base: origin + path, github, gitlab }
}

export function reviewPage(url: string, source: string, target: string): string | undefined {
  const repo = repository(url)
  if (!repo) return
  if (source === target || !branch.safeParse(source).success || !branch.safeParse(target).success) return repo.base
  if (repo.github) {
    return `${repo.base}/compare/${encodeURIComponent(target)}...${encodeURIComponent(source)}?expand=1`
  }
  if (repo.gitlab) {
    const page = new URL(`${repo.base}/-/merge_requests/new`)
    page.searchParams.set('merge_request[source_branch]', source)
    page.searchParams.set('merge_request[target_branch]', target)
    return page.href
  }
  return repo.base
}

export function validateReviewUrl(url: string, remoteUrl: string): string {
  const repo = repository(remoteUrl)
  // Match the raw path before URL normalization can erase traversal or userinfo.
  const review = /^(https:\/\/[^/@?#]+)(\/[\w./-]+)\/(pull|-\/merge_requests)\/([1-9]\d*)\/?$/.exec(url)
  if (!repo || !review || /[\s\\\p{Cc}]/u.test(url)) {
    throw new Error('请填写当前仓库的 HTTPS 审核链接，去掉凭据、参数和锚点。')
  }
  const [, authority, path, route, number] = review
  const base = authority.toLowerCase().replace(/:443$/, '') + path
  const sameRepo = repo.github ? base.toLowerCase() === repo.base.toLowerCase() : base === repo.base
  // A matching GitLab MR path identifies a self-hosted instance even on a neutral host.
  if (!sameRepo || route !== (repo.github ? 'pull' : '-/merge_requests')) {
    throw new Error('审核链接与当前仓库或审核平台不一致。')
  }
  return `${repo.base}/${route}/${number}`
}
