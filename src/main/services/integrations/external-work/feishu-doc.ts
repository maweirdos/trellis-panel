import type { FeishuHttp } from '@main/services/integrations/feishu-workspace/vendor-http'
import { recordOf, rowsOf, textOf } from '@main/services/integrations/transport'
import type { ExternalLinkPreview } from '@shared/external-work'

export type FeishuDocumentReadContext =
  | { configured: false; hasAccount: false; docsReadGranted: false }
  | {
      configured: true
      hasAccount: boolean
      docsReadGranted: boolean
      http: FeishuHttp
      userAccessToken: string | null
      getTenantToken: () => Promise<string>
    }

interface ParsedFeishuUrl {
  kind: 'wiki' | 'docx' | 'doc' | 'sheet' | 'bitable' | 'slides' | 'mindnote' | 'unknown'
  token: string
  host: string
}

const FEISHU_HOST_REGEX = /(?:^|\.)(?:feishu\.cn|larkoffice\.com|larksuite\.com)$/i

export function parseFeishuDocUrl(rawUrl: string): ParsedFeishuUrl | null {
  let url: URL
  try { url = new URL(rawUrl) } catch { return null }
  if (!['http:', 'https:'].includes(url.protocol)) return null
  if (!FEISHU_HOST_REGEX.test(url.hostname)) return null
  const segments = url.pathname.split('/').filter(Boolean)
  if (segments.length < 2) return null
  const head = segments[0].toLowerCase()
  const token = segments[1].replace(/[^A-Za-z0-9_-]/g, '')
  if (!token || token.length < 6) return null
  if (head === 'wiki') return { kind: 'wiki', token, host: url.hostname }
  if (head === 'docx') return { kind: 'docx', token, host: url.hostname }
  if (head === 'docs') return { kind: 'doc', token, host: url.hostname }
  if (head === 'sheets') return { kind: 'sheet', token, host: url.hostname }
  if (head === 'base') return { kind: 'bitable', token, host: url.hostname }
  if (head === 'slides') return { kind: 'slides', token, host: url.hostname }
  if (head === 'mindnotes') return { kind: 'mindnote', token, host: url.hostname }
  return { kind: 'unknown', token, host: url.hostname }
}

const CODE_LANG_MAP: Record<number, string> = {
  1: '', 7: 'bash', 12: 'c', 13: 'cpp', 14: 'csharp', 15: 'css',
  22: 'go', 24: 'html', 28: 'json', 29: 'java', 30: 'javascript',
  32: 'kotlin', 39: 'markdown', 49: 'python', 53: 'rust', 56: 'sql',
  60: 'shell', 63: 'typescript', 66: 'xml', 67: 'yaml'
}

const OBJ_TYPE_LABELS: Record<string, string> = {
  docx: '飞书云文档',
  doc: '飞书旧版文档',
  sheet: '飞书电子表格',
  bitable: '飞书多维表格',
  mindnote: '飞书思维笔记',
  slides: '飞书幻灯片',
  file: '飞书云盘文件'
}

function renderTextElements(elements: unknown): string {
  const list = rowsOf(Array.isArray(elements) ? elements : [])
  const out: string[] = []
  for (const el of list) {
    const textRun = recordOf(el.text_run)
    const mentionDoc = recordOf(el.mention_doc)
    const mentionUser = recordOf(el.mention_user)
    const equation = recordOf(el.equation)
    if (textRun.content !== undefined) {
      let content = textOf(textRun.content)
      if (!content) continue
      const style = recordOf(textRun.text_element_style)
      const linkUrl = textOf(recordOf(style.link).url)
      if (style.inline_code === true) content = `\`${content.replace(/`/g, '\\`')}\``
      if (style.bold === true) content = `**${content}**`
      if (style.italic === true) content = `*${content}*`
      if (style.strikethrough === true) content = `~~${content}~~`
      if (linkUrl) {
        let decoded = linkUrl
        try { decoded = decodeURIComponent(linkUrl) } catch { /* keep raw */ }
        content = `[${content}](${decoded})`
      }
      out.push(content)
    } else if (textOf(mentionDoc.title) || textOf(mentionDoc.url)) {
      const title = textOf(mentionDoc.title) || '关联文档'
      const url = textOf(mentionDoc.url)
      out.push(url ? `[${title}](${url})` : title)
    } else if (textOf(mentionUser.user_id)) {
      out.push('@成员')
    } else if (textOf(equation.content)) {
      out.push(`\`${textOf(equation.content).trim()}\``)
    }
  }
  return out.join('')
}

/** 将飞书 Docx blocks 列表忠实转换为标准 GFM Markdown，供 crux 原生 MarkdownView 渲染。 */
export function convertFeishuBlocksToMarkdown(rawItems: unknown[]): string {
  const items = rowsOf(rawItems)
  const lines: string[] = []
  let orderedCounter = 0

  for (const block of items) {
    const blockType = typeof block.block_type === 'number' ? block.block_type : 0
    if (blockType === 1) continue // page root
    if (blockType !== 13) orderedCounter = 0

    switch (blockType) {
      case 2: { // text paragraph
        const text = renderTextElements(recordOf(block.text).elements).trim()
        if (text) lines.push(text, '')
        break
      }
      case 3: case 4: case 5: case 6: case 7: case 8: { // heading1 ~ heading6
        const level = blockType - 2
        const fieldKey = `heading${level}`
        const headingText = renderTextElements(recordOf(block[fieldKey]).elements).trim()
        if (headingText) lines.push(`${'#'.repeat(level)} ${headingText}`, '')
        break
      }
      case 12: { // bullet
        const text = renderTextElements(recordOf(block.bullet).elements).trim()
        if (text) lines.push(`- ${text}`)
        break
      }
      case 13: { // ordered
        orderedCounter += 1
        const text = renderTextElements(recordOf(block.ordered).elements).trim()
        if (text) lines.push(`${orderedCounter}. ${text}`)
        break
      }
      case 14: { // code
        const codeObj = recordOf(block.code)
        const text = renderTextElements(codeObj.elements)
        const langId = typeof recordOf(codeObj.style).language === 'number' ? Number(recordOf(codeObj.style).language) : 1
        const lang = CODE_LANG_MAP[langId] ?? ''
        lines.push(`\`\`\`${lang}`, text, '```', '')
        break
      }
      case 15: { // quote
        const text = renderTextElements(recordOf(block.quote).elements).trim()
        if (text) lines.push(`> ${text}`, '')
        break
      }
      case 17: { // todo
        const todo = recordOf(block.todo)
        const done = recordOf(todo.style).done === true
        const text = renderTextElements(todo.elements).trim()
        if (text) lines.push(`- [${done ? 'x' : ' '}] ${text}`)
        break
      }
      case 19: { // callout
        const callout = recordOf(block.callout)
        const text = renderTextElements(callout.elements).trim()
        if (text) lines.push(`> ${text}`, '')
        break
      }
      case 22: { // divider
        lines.push('---', '')
        break
      }
      case 27: { // image
        lines.push('> [文档内嵌图片 — 点击右上角在飞书查看原图]', '')
        break
      }
      default: {
        // 尝试读取常见块类型的通用文本，防止漏掉自定义容器
        for (const key of ['heading7', 'heading8', 'heading9', 'quote_container']) {
          const container = recordOf(block[key])
          const text = renderTextElements(container.elements).trim()
          if (text) {
            lines.push(text, '')
            break
          }
        }
      }
    }
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

function summarizeText(raw: string, title: string): string {
  const lines = raw
    .replace(/^#+\s+/gm, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]\n]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_~`>]+/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && l !== title.trim())
  return lines.join(' ').replace(/\s+/g, ' ').slice(0, 260)
}

function parseFeishuUnixSeconds(raw: unknown): number | null {
  const str = textOf(raw)
  if (!str) return null
  const num = Number(str)
  if (!Number.isFinite(num) || num <= 0) return null
  return num > 10_000_000_000 ? Math.floor(num) : Math.floor(num * 1000)
}

async function fetchWithTokenFallback<T>(
  ctx: Extract<FeishuDocumentReadContext, { configured: true }>,
  runner: (token: string) => Promise<T>
): Promise<{ ok: true; data: T } | { ok: false; denied: boolean; message: string }> {
  const attempts: string[] = []
  if (ctx.userAccessToken) attempts.push(ctx.userAccessToken)
  let lastError = '无法访问飞书云文档接口'
  let sawDenied = false

  for (const token of attempts) {
    try {
      return { ok: true, data: await runner(token) }
    } catch (error) {
      lastError = error instanceof Error ? error.message : lastError
      if (/99991663|99991672|99991668|131006|1770032|401|403|拒绝/.test(lastError)) {
        sawDenied = true
      }
    }
  }

  // 若未持有有效个人令牌或个人令牌无权，尝试组织应用 tenant_access_token 作为只读兜底
  try {
    const tenantToken = await ctx.getTenantToken()
    return { ok: true, data: await runner(tenantToken) }
  } catch (error) {
    const msg = error instanceof Error ? error.message : lastError
    if (/99991663|99991672|99991668|131006|1770032|401|403|拒绝/.test(msg)) sawDenied = true
    return { ok: false, denied: sawDenied, message: msg }
  }
}

export async function resolveFeishuDocumentLink(
  rawUrl: string,
  mode: 'card' | 'full',
  ctx: FeishuDocumentReadContext | null,
  signal?: AbortSignal
): Promise<ExternalLinkPreview> {
  const parsed = parseFeishuDocUrl(rawUrl)
  const fallbackTitle = parsed ? `飞书云文档 · ${parsed.token.slice(0, 16)}` : '飞书云文档'

  if (!ctx || !ctx.configured) {
    return {
      url: rawUrl,
      source: 'feishu',
      kind: 'doc',
      status: 'needs_auth',
      siteName: '飞书知识库',
      title: fallbackTitle,
      excerpt: '尚未在应用集成中配置飞书组织应用，连接并授权后可直接在 crux 内预览文档全文与摘要。',
      actionHint: '前往「应用集成 → 飞书」绑定组织应用并授权个人账号',
      needsIntegrationProvider: 'feishu'
    }
  }

  if (!parsed) {
    return {
      url: rawUrl,
      source: 'feishu',
      kind: 'doc',
      status: 'unavailable',
      siteName: '飞书文档',
      title: fallbackTitle,
      excerpt: '无法从该链接中识别飞书文档 Token，请点击右上角在浏览器中打开。'
    }
  }

  const resolved = await fetchWithTokenFallback(ctx, async (token) => {
    let objType: string = parsed.kind
    let objToken = parsed.token
    let title = ''
    let updatedAt: number | null = null
    let siteName = parsed.kind === 'wiki' ? '飞书知识库' : (OBJ_TYPE_LABELS[parsed.kind] ?? '飞书云文档')

    if (parsed.kind === 'wiki') {
      const nodeRes = await ctx.http.api(`/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(parsed.token)}`, { token, signal })
      const node = recordOf(recordOf(nodeRes.data).node)
      title = textOf(node.title)
      objType = textOf(node.obj_type) || 'docx'
      objToken = textOf(node.obj_token) || parsed.token
      updatedAt = parseFeishuUnixSeconds(node.obj_edit_time) ?? parseFeishuUnixSeconds(node.node_create_time)
      siteName = `飞书知识库 · ${OBJ_TYPE_LABELS[objType] ?? '文档'}`
    }

    if (objType === 'docx') {
      if (!title) {
        const docRes = await ctx.http.api(`/open-apis/docx/v1/documents/${encodeURIComponent(objToken)}`, { token, signal })
        const doc = recordOf(recordOf(docRes.data).document)
        title = textOf(doc.title) || fallbackTitle
      }

      if (mode === 'card') {
        const rawRes = await ctx.http.api(`/open-apis/docx/v1/documents/${encodeURIComponent(objToken)}/raw_content`, { token, signal })
        const rawText = textOf(recordOf(rawRes.data).content)
        return {
          siteName,
          title: title || fallbackTitle,
          excerpt: summarizeText(rawText, title) || '点击在右侧伴随舞台阅读飞书云文档全文。',
          updatedAt,
          contentMarkdown: null as string | null
        }
      }

      // 完整阅读模式：拉取 Docx blocks 转为干净 Markdown（最多 3 页 600 块，防止超大文档拖垮内存）
      const allBlocks: unknown[] = []
      let pageToken = ''
      for (let page = 0; page < 3; page += 1) {
        const qs = new URLSearchParams({ page_size: '200' })
        if (pageToken) qs.set('page_token', pageToken)
        const blockRes = await ctx.http.api(`/open-apis/docx/v1/documents/${encodeURIComponent(objToken)}/blocks?${qs}`, { token, signal })
        const data = recordOf(blockRes.data)
        const items = Array.isArray(data.items) ? data.items : []
        allBlocks.push(...items)
        if (data.has_more !== true || !textOf(data.page_token)) break
        pageToken = textOf(data.page_token)
      }

      let markdown = convertFeishuBlocksToMarkdown(allBlocks)
      if (!markdown) {
        const rawRes = await ctx.http.api(`/open-apis/docx/v1/documents/${encodeURIComponent(objToken)}/raw_content`, { token, signal })
        markdown = textOf(recordOf(rawRes.data).content).trim()
      }

      return {
        siteName,
        title: title || fallbackTitle,
        excerpt: summarizeText(markdown, title) || '飞书云文档正文为空。',
        updatedAt,
        contentMarkdown: (markdown || '飞书云文档正文为空。').slice(0, 120 * 1024)
      }
    }

    const typeLabel = OBJ_TYPE_LABELS[objType] ?? '飞书文档'
    return {
      siteName,
      title: title || `${typeLabel} · ${objToken.slice(0, 14)}`,
      excerpt: `该链接指向${typeLabel}，当前已读取真实标题与元信息；完整表格/画板交互建议点右上角在飞书打开。`,
      updatedAt,
      contentMarkdown: mode === 'full'
        ? `> 当前链接指向 **${typeLabel}**（\`${objToken}\`），暂不支持在应用内直接编辑表格/画板视图，你可以点击右上角在飞书中打开查看。`
        : null
    }
  })

  if (!resolved.ok) {
    const needsAuth = !ctx.hasAccount || !ctx.docsReadGranted || resolved.denied
    return {
      url: rawUrl,
      source: 'feishu',
      kind: 'doc',
      status: needsAuth ? 'needs_auth' : 'unavailable',
      siteName: '飞书知识库',
      title: fallbackTitle,
      excerpt: needsAuth
        ? '当前飞书授权未覆盖该云文档（需在飞书开放平台开通 wiki/docx/drive 只读权限并在 crux 重新授权个人账号）。'
        : `读取飞书文档失败：${resolved.message}`,
      actionHint: needsAuth ? '前往「应用集成 → 飞书」点击「授权云文档」后即可原位预览' : null,
      needsIntegrationProvider: needsAuth ? 'feishu' : null
    }
  }

  return {
    url: rawUrl,
    source: 'feishu',
    kind: 'doc',
    status: 'ready',
    siteName: resolved.data.siteName.slice(0, 120),
    title: resolved.data.title.slice(0, 300),
    excerpt: resolved.data.excerpt.slice(0, 600),
    updatedAt: resolved.data.updatedAt,
    contentMarkdown: resolved.data.contentMarkdown
  }
}
