import { getGitlabAccessToken } from '@main/services/gitlab'
import { gitlabOAuthAccessToken } from '@main/services/integrations/providers/gitlab-authorization'
import { integrationSnapshot, resolveConnection } from '@main/services/integrations/service'
import { integrationFetch, recordOf, rowsOf, textOf } from '@main/services/integrations/transport'
import type { ResolvedConnection } from '@main/services/integrations/types'
import { proxiedFetch } from '@main/services/proxy'
import { getSettings } from '@main/services/store'
import type { ExternalLinkDiffFile, ExternalLinkPreview } from '@shared/external-work'
import { parseFeishuDocUrl, resolveFeishuDocumentLink, type FeishuDocumentReadContext } from './feishu-doc'

const CACHE_TTL_MS = 5 * 60_000
const MAX_CACHE_ENTRIES = 120
const MAX_HTML_BYTES = 512 * 1024
const MAX_OG_IMAGE_BYTES = 512 * 1024
const MAX_FAVICON_BYTES = 64 * 1024
const WEB_FETCH_TIMEOUT_MS = 6_000

const cache = new Map<string, { expiresAt: number; data: ExternalLinkPreview }>()
const inFlight = new Map<string, Promise<ExternalLinkPreview>>()

function getCached(key: string): ExternalLinkPreview | null {
  const hit = cache.get(key)
  if (!hit) return null
  if (hit.expiresAt <= Date.now()) {
    cache.delete(key)
    return null
  }
  return hit.data
}

function setCached(key: string, data: ExternalLinkPreview): void {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  // 需要授权的状态缩短缓存时间（15 秒），方便用户刚授权完立刻刷新生效
  const ttl = data.status === 'needs_auth' ? 15_000 : CACHE_TTL_MS
  cache.set(key, { expiresAt: Date.now() + ttl, data })
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/\s+/g, ' ')
    .trim()
}

function parseIsoMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms) : null
}

function countDiffStats(diffText: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) additions += 1
    else if (line.startsWith('-')) deletions += 1
  }
  return { additions, deletions }
}

/* =========================================================================
   GitLab 原位预览（复用到期自动刷新的 read_api 凭据，严格同源隔离）
   ========================================================================= */

interface ParsedGitlabUrl {
  origin: string
  projectPath: string
  kind: 'commit' | 'mr' | 'file'
  ref: string
  filePath?: string
}

export function parseGitlabResourceUrl(rawUrl: string): ParsedGitlabUrl | null {
  let url: URL
  try { url = new URL(rawUrl) } catch { return null }
  if (!['http:', 'https:'].includes(url.protocol)) return null
  const commitMatch = url.pathname.match(/^\/(.+?)\/-\/commit\/([0-9a-f]{7,40})\/?$/i)
  if (commitMatch) {
    return { origin: url.origin, projectPath: decodeURIComponent(commitMatch[1]), kind: 'commit', ref: commitMatch[2] }
  }
  const mrMatch = url.pathname.match(/^\/(.+?)\/-\/merge_requests\/(\d+)\/?$/i)
  if (mrMatch) {
    return { origin: url.origin, projectPath: decodeURIComponent(mrMatch[1]), kind: 'mr', ref: mrMatch[2] }
  }
  const blobMatch = url.pathname.match(/^\/(.+?)\/-\/blob\/([^/]+)\/(.+)$/i)
  if (blobMatch) {
    return {
      origin: url.origin,
      projectPath: decodeURIComponent(blobMatch[1]),
      kind: 'file',
      ref: decodeURIComponent(blobMatch[2]),
      filePath: decodeURIComponent(blobMatch[3])
    }
  }
  return null
}

function findMatchingGitlabConnection(origin: string): ResolvedConnection | null {
  const snapshot = integrationSnapshot()
  for (const conn of snapshot.connections) {
    if (conn.providerId !== 'gitlab' || !conn.enabled || !conn.config.baseUrl) continue
    try {
      const base = new URL(conn.config.baseUrl)
      if (base.origin !== origin) continue
      return resolveConnection({ connectionId: conn.id, connectionRevision: conn.revision })
    } catch {
      continue
    }
  }
  return null
}

async function resolveGitlabAuthHeader(connection: ResolvedConnection): Promise<Record<string, string> | null> {
  const oauth = connection.public.legacy || connection.public.config.authMethod === 'oauth2'
  const token = connection.public.legacy
    ? await getGitlabAccessToken(getSettings().gitlab)
    : oauth
      ? await gitlabOAuthAccessToken(connection)
      : connection.secrets.token
  if (!token) return null
  return oauth ? { Authorization: `Bearer ${token}` } : { 'PRIVATE-TOKEN': token }
}

async function resolveGitlabLink(
  rawUrl: string,
  parsed: ParsedGitlabUrl,
  mode: 'card' | 'full',
  signal?: AbortSignal
): Promise<ExternalLinkPreview> {
  const connection = findMatchingGitlabConnection(parsed.origin)
  const fallbackTitle = parsed.kind === 'commit'
    ? `提交 ${parsed.ref.slice(0, 8)} · ${parsed.projectPath}`
    : parsed.kind === 'mr'
      ? `合并请求 !${parsed.ref} · ${parsed.projectPath}`
      : `${parsed.filePath ?? '仓库文件'} · ${parsed.projectPath}`

  if (!connection) {
    return {
      url: rawUrl,
      source: 'gitlab',
      kind: parsed.kind,
      status: 'needs_auth',
      siteName: `GitLab · ${parsed.projectPath}`,
      title: fallbackTitle,
      excerpt: '连接该 GitLab 实例后，可直接在 crux 右侧伴随舞台查看完整代码 Diff 与文件内容。',
      actionHint: '前往「应用集成 → GitLab」连接对应实例',
      needsIntegrationProvider: 'gitlab'
    }
  }

  const headers = await resolveGitlabAuthHeader(connection)
  if (!headers) {
    return {
      url: rawUrl,
      source: 'gitlab',
      kind: parsed.kind,
      status: 'needs_auth',
      siteName: `GitLab · ${parsed.projectPath}`,
      title: fallbackTitle,
      excerpt: '当前 GitLab 授权凭据已过期或缺失，重新验证后即可原位查看代码 Diff。',
      actionHint: '前往「应用集成 → GitLab」刷新或重新授权',
      needsIntegrationProvider: 'gitlab'
    }
  }

  const base = connection.public.config.baseUrl.replace(/\/+$/, '')
  const encodedProject = encodeURIComponent(parsed.projectPath)
  const fetchJson = async (apiPath: string): Promise<{ ok: boolean; status: number; body: unknown }> => {
    const target = new URL(`${base}/api/v4${apiPath}`)
    if (target.origin !== parsed.origin) {
      throw new Error('GitLab 请求越出目标实例边界')
    }
    const res = await integrationFetch(target, {
      method: 'GET',
      headers: { Accept: 'application/json', ...headers },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12_000)]) : AbortSignal.timeout(12_000)
    })
    const body = res.ok ? await res.json().catch(() => null) : null
    return { ok: res.ok, status: res.status, body }
  }

  try {
    if (parsed.kind === 'commit') {
      const info = await fetchJson(`/projects/${encodedProject}/repository/commits/${encodeURIComponent(parsed.ref)}`)
      if (!info.ok || !info.body) {
        return {
          url: rawUrl,
          source: 'gitlab',
          kind: 'commit',
          status: info.status === 401 || info.status === 403 ? 'denied' : 'unavailable',
          siteName: `GitLab · ${parsed.projectPath}`,
          title: fallbackTitle,
          excerpt: info.status === 401 || info.status === 403
            ? '当前 GitLab 账号缺少该仓库的只读权限。'
            : `未能读取该提交详情（HTTP ${info.status}）。`
        }
      }
      const commit = recordOf(info.body)
      const sha = textOf(commit.id) || parsed.ref
      const shortId = textOf(commit.short_id) || sha.slice(0, 8)
      const title = textOf(commit.title) || fallbackTitle
      const message = textOf(commit.message) || title
      const author = textOf(commit.author_name) || textOf(commit.committer_name) || null
      const updatedAt = parseIsoMs(commit.committed_date) ?? parseIsoMs(commit.created_at)
      const stats = recordOf(commit.stats)
      let additions = typeof stats.additions === 'number' ? Math.max(0, Math.floor(stats.additions)) : 0
      let deletions = typeof stats.deletions === 'number' ? Math.max(0, Math.floor(stats.deletions)) : 0

      let diffFiles: ExternalLinkDiffFile[] | undefined
      if (mode === 'full') {
        const diffRes = await fetchJson(`/projects/${encodedProject}/repository/commits/${encodeURIComponent(sha)}/diff`)
        if (diffRes.ok && Array.isArray(diffRes.body)) {
          const rows = rowsOf(diffRes.body).slice(0, 60)
          diffFiles = rows.map((entry) => {
            const diffStr = textOf(entry.diff).slice(0, 24 * 1024)
            const fileStats = countDiffStats(diffStr)
            return {
              oldPath: textOf(entry.old_path).slice(0, 512),
              newPath: textOf(entry.new_path).slice(0, 512),
              newFile: entry.new_file === true,
              deletedFile: entry.deleted_file === true,
              renamedFile: entry.renamed_file === true,
              additions: fileStats.additions,
              deletions: fileStats.deletions,
              diff: diffStr
            }
          })
          if (additions === 0 && deletions === 0) {
            additions = diffFiles.reduce((sum, f) => sum + f.additions, 0)
            deletions = diffFiles.reduce((sum, f) => sum + f.deletions, 0)
          }
        }
      }

      return {
        url: rawUrl,
        source: 'gitlab',
        kind: 'commit',
        status: 'ready',
        siteName: `GitLab · ${parsed.projectPath}`,
        title: title.slice(0, 300),
        excerpt: message.replace(/\s+/g, ' ').slice(0, 400),
        author,
        updatedAt,
        contentMarkdown: mode === 'full' ? message.slice(0, 32 * 1024) : null,
        commitMeta: {
          sha,
          shortId,
          repo: parsed.projectPath,
          additions,
          deletions,
          fileCount: diffFiles?.length ?? 0
        },
        ...(diffFiles ? { diffFiles } : {})
      }
    }

    if (parsed.kind === 'mr') {
      const mrPath = mode === 'full'
        ? `/projects/${encodedProject}/merge_requests/${encodeURIComponent(parsed.ref)}/changes`
        : `/projects/${encodedProject}/merge_requests/${encodeURIComponent(parsed.ref)}`
      const info = await fetchJson(mrPath)
      if (!info.ok || !info.body) {
        return {
          url: rawUrl,
          source: 'gitlab',
          kind: 'mr',
          status: info.status === 401 || info.status === 403 ? 'denied' : 'unavailable',
          siteName: `GitLab · ${parsed.projectPath}`,
          title: fallbackTitle,
          excerpt: `未能读取合并请求详情（HTTP ${info.status}）。`
        }
      }
      const mr = recordOf(info.body)
      const title = textOf(mr.title) || fallbackTitle
      const desc = textOf(mr.description)
      const author = textOf(recordOf(mr.author).name) || textOf(recordOf(mr.author).username) || null
      const sourceBranch = textOf(mr.source_branch)
      const targetBranch = textOf(mr.target_branch)
      const state = textOf(mr.state)
      const updatedAt = parseIsoMs(mr.updated_at) ?? parseIsoMs(mr.created_at)
      const changes = Array.isArray(mr.changes) ? rowsOf(mr.changes).slice(0, 60) : []
      const diffFiles: ExternalLinkDiffFile[] | undefined = mode === 'full'
        ? changes.map((entry) => {
            const diffStr = textOf(entry.diff).slice(0, 24 * 1024)
            const st = countDiffStats(diffStr)
            return {
              oldPath: textOf(entry.old_path).slice(0, 512),
              newPath: textOf(entry.new_path).slice(0, 512),
              newFile: entry.new_file === true,
              deletedFile: entry.deleted_file === true,
              renamedFile: entry.renamed_file === true,
              additions: st.additions,
              deletions: st.deletions,
              diff: diffStr
            }
          })
        : undefined
      const additions = diffFiles ? diffFiles.reduce((s, f) => s + f.additions, 0) : 0
      const deletions = diffFiles ? diffFiles.reduce((s, f) => s + f.deletions, 0) : 0

      return {
        url: rawUrl,
        source: 'gitlab',
        kind: 'mr',
        status: 'ready',
        siteName: `GitLab MR !${parsed.ref} · ${parsed.projectPath}`,
        title: title.slice(0, 300),
        excerpt: (desc || `${sourceBranch} → ${targetBranch} · 状态：${state}`).replace(/\s+/g, ' ').slice(0, 400),
        author,
        updatedAt,
        contentMarkdown: mode === 'full' ? (desc || `分支：\`${sourceBranch}\` → \`${targetBranch}\`（状态：${state}）`).slice(0, 64 * 1024) : null,
        commitMeta: {
          sha: `!${parsed.ref}`,
          shortId: `!${parsed.ref}`,
          repo: parsed.projectPath,
          branch: sourceBranch && targetBranch ? `${sourceBranch} → ${targetBranch}` : sourceBranch || null,
          additions,
          deletions,
          fileCount: diffFiles?.length ?? 0
        },
        ...(diffFiles ? { diffFiles } : {})
      }
    }

    // 仓库源码 / Markdown 文件预览
    const filePath = parsed.filePath ?? ''
    const target = new URL(`${base}/api/v4/projects/${encodedProject}/repository/files/${encodeURIComponent(filePath)}/raw?ref=${encodeURIComponent(parsed.ref)}`)
    const res = await integrationFetch(target, {
      method: 'GET',
      headers,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12_000)]) : AbortSignal.timeout(12_000)
    })
    if (!res.ok) {
      return {
        url: rawUrl,
        source: 'gitlab',
        kind: 'file',
        status: res.status === 401 || res.status === 403 ? 'denied' : 'unavailable',
        siteName: `GitLab · ${parsed.projectPath}`,
        title: filePath || fallbackTitle,
        excerpt: `未能读取仓库文件内容（HTTP ${res.status}）。`
      }
    }
    const rawText = (await res.text()).slice(0, 100 * 1024)
    const isMd = /\.(?:md|markdown|mdx)$/i.test(filePath)
    const ext = filePath.split('.').pop()?.toLowerCase() ?? ''
    return {
      url: rawUrl,
      source: 'gitlab',
      kind: 'file',
      status: 'ready',
      siteName: `GitLab · ${parsed.projectPath}`,
      title: filePath.slice(0, 300),
      excerpt: rawText.replace(/\s+/g, ' ').slice(0, 260),
      contentMarkdown: mode === 'full' ? (isMd ? rawText : `\`\`\`${ext}\n${rawText}\n\`\`\``) : null
    }
  } catch (error) {
    return {
      url: rawUrl,
      source: 'gitlab',
      kind: parsed.kind,
      status: 'unavailable',
      siteName: `GitLab · ${parsed.projectPath}`,
      title: fallbackTitle,
      excerpt: error instanceof Error ? error.message.slice(0, 260) : '读取 GitLab 内容失败。'
    }
  }
}

/* =========================================================================
   通用网页 Open Graph / Meta 摘要卡解析（零凭据外泄、流式上限 512 KB）
   ========================================================================= */

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return (await response.text()).slice(0, maxBytes)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done || !value) break
      const remain = maxBytes - total
      if (remain <= 0) break
      chunks.push(value.byteLength > remain ? value.subarray(0, remain) : value)
      total += Math.min(value.byteLength, remain)
      if (total >= maxBytes) break
    }
  } finally {
    void reader.cancel().catch(() => undefined)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function fetchSafeImageDataUrl(imageUrl: string, maxBytes: number, signal?: AbortSignal): Promise<string | null> {
  let target: URL
  try { target = new URL(imageUrl) } catch { return null }
  if (!['http:', 'https:'].includes(target.protocol)) return null
  try {
    const res = await proxiedFetch(target.href, {
      method: 'GET',
      redirect: 'follow',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(4_000)]) : AbortSignal.timeout(4_000),
      headers: { Accept: 'image/png,image/jpeg,image/webp,image/gif,image/x-icon,image/svg+xml,*/*' }
    })
    if (!res.ok) return null
    const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    if (!contentType.startsWith('image/')) return null
    const declaredLen = Number(res.headers.get('content-length') || '0')
    if (declaredLen > maxBytes) return null
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.byteLength === 0 || buf.byteLength > maxBytes) return null
    return `data:${contentType};base64,${buf.toString('base64')}`
  } catch {
    return null
  }
}

function extractMetaContent(html: string, keys: readonly string[]): string | null {
  const metaTags = html.match(/<meta\b[^>]*>/gi) ?? []
  for (const tag of metaTags) {
    const prop = tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1]?.toLowerCase()
    if (!prop || !keys.includes(prop)) continue
    const content = tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i)?.[1]
    if (content && content.trim()) return decodeHtmlEntities(content)
  }
  return null
}

function extractIconHref(html: string): string | null {
  const linkTags = html.match(/<link\b[^>]*>/gi) ?? []
  for (const tag of linkTags) {
    const rel = tag.match(/\brel\s*=\s*["']([^"']+)["']/i)?.[1]?.toLowerCase() ?? ''
    if (!rel.includes('icon')) continue
    const href = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1]
    if (href && href.trim()) return href.trim()
  }
  return null
}

async function resolveWebPageCard(rawUrl: string, signal?: AbortSignal): Promise<ExternalLinkPreview> {
  let parsedUrl: URL
  try { parsedUrl = new URL(rawUrl) } catch {
    return {
      url: rawUrl, source: 'web', kind: 'webpage', status: 'unavailable',
      siteName: '外部链接', title: rawUrl, excerpt: '链接格式无效。'
    }
  }
  const host = parsedUrl.hostname.replace(/^www\./i, '')
  try {
    const res = await proxiedFetch(parsedUrl.href, {
      method: 'GET',
      redirect: 'follow',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(WEB_FETCH_TIMEOUT_MS)]) : AbortSignal.timeout(WEB_FETCH_TIMEOUT_MS),
      headers: {
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'User-Agent': 'CruxLinkPreview/1.0'
      }
    })
    if (res.status === 401 || res.status === 403) {
      return {
        url: rawUrl, source: 'web', kind: 'webpage', status: 'needs_auth',
        siteName: host, title: host, excerpt: '该网页需要登录态才能读取摘要，请点击在浏览器中打开。'
      }
    }
    if (!res.ok) {
      return {
        url: rawUrl, source: 'web', kind: 'webpage', status: 'unavailable',
        siteName: host, title: host, excerpt: `未能读取网页摘要（HTTP ${res.status}）。`
      }
    }
    const contentType = (res.headers.get('content-type') || '').toLowerCase()
    if (!contentType.includes('text/html') && !contentType.includes('application/xhtml')) {
      return {
        url: rawUrl, source: 'web', kind: 'webpage', status: 'ready',
        siteName: host, title: decodeURIComponent(parsedUrl.pathname.split('/').pop() || host),
        excerpt: `外部资源（${contentType.split(';')[0] || '文件'}）`
      }
    }

    const html = await readBoundedText(res, MAX_HTML_BYTES)
    const headHtml = html.slice(0, 64 * 1024)
    const rawTitleTag = headHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
    const title = extractMetaContent(headHtml, ['og:title', 'twitter:title'])
      || (rawTitleTag ? decodeHtmlEntities(rawTitleTag) : '')
      || host
    const excerpt = extractMetaContent(headHtml, ['og:description', 'twitter:description', 'description']) || ''
    const siteName = extractMetaContent(headHtml, ['og:site_name', 'application-name']) || host
    const publishedRaw = extractMetaContent(headHtml, ['article:modified_time', 'article:published_time', 'og:updated_time'])
    const updatedAt = parseIsoMs(publishedRaw)
    const finalBase = res.url || parsedUrl.href

    const rawOgImage = extractMetaContent(headHtml, ['og:image', 'twitter:image'])
    const rawFavicon = extractIconHref(headHtml) || '/favicon.ico'
    const resolveRel = (href: string | null): string | null => {
      if (!href) return null
      try { return new URL(href, finalBase).href } catch { return null }
    }
    const [imageUrl, faviconUrl] = await Promise.all([
      resolveRel(rawOgImage) ? fetchSafeImageDataUrl(resolveRel(rawOgImage)!, MAX_OG_IMAGE_BYTES, signal) : Promise.resolve(null),
      resolveRel(rawFavicon) ? fetchSafeImageDataUrl(resolveRel(rawFavicon)!, MAX_FAVICON_BYTES, signal) : Promise.resolve(null)
    ])

    return {
      url: rawUrl,
      source: 'web',
      kind: 'webpage',
      status: 'ready',
      siteName: siteName.slice(0, 120),
      title: title.slice(0, 300),
      excerpt: excerpt.slice(0, 600),
      updatedAt,
      imageUrl,
      faviconUrl
    }
  } catch {
    return {
      url: rawUrl,
      source: 'web',
      kind: 'webpage',
      status: 'unavailable',
      siteName: host,
      title: host,
      excerpt: '暂无法抓取该链接摘要，可点击右上角在浏览器中打开。'
    }
  }
}

export async function resolveExternalLink(
  input: { url: string; mode: 'card' | 'full' },
  deps: { getFeishuContext: (signal?: AbortSignal) => Promise<FeishuDocumentReadContext | null> },
  signal?: AbortSignal
): Promise<ExternalLinkPreview> {
  const cacheKey = `${input.mode}:${input.url}`
  const cached = getCached(cacheKey)
  if (cached) return cached

  const existing = inFlight.get(cacheKey)
  if (existing) return existing

  const work = (async (): Promise<ExternalLinkPreview> => {
    let result: ExternalLinkPreview
    if (parseFeishuDocUrl(input.url)) {
      const feishuCtx = await deps.getFeishuContext(signal).catch(() => null)
      result = await resolveFeishuDocumentLink(input.url, input.mode, feishuCtx, signal)
    } else {
      const gitlabParsed = parseGitlabResourceUrl(input.url)
      if (gitlabParsed) {
        result = await resolveGitlabLink(input.url, gitlabParsed, input.mode, signal)
      } else {
        result = await resolveWebPageCard(input.url, signal)
      }
    }
    setCached(cacheKey, result)
    return result
  })().finally(() => {
    inFlight.delete(cacheKey)
  })

  inFlight.set(cacheKey, work)
  return work
}
