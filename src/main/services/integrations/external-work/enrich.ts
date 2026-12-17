import type {
  ExternalCodeActivity,
  ExternalDocReference,
  ExternalWorkAttachment,
  ExternalWorkBrief,
  ExternalWorkComment,
  ExternalWorkSignal,
  ExternalWorkStructuredSection
} from '../../../../shared/external-work'

const URL_REGEX = /https?:\/\/[^\s<>"'`)\]]+/gi

type SectionRule = {
  kind: ExternalWorkStructuredSection['kind']
  label: string
  pattern: RegExp
}

const SECTION_RULES: readonly SectionRule[] = [
  { kind: 'repro', label: '操作路径', pattern: /^(?:操作步骤|复现步骤|复现路径|操作路径|重现步骤|测试步骤|操作流程|步骤)$/i },
  { kind: 'actual', label: '实际结果', pattern: /^(?:实际结果|当前结果|当前现象|异常现象|问题描述|问题现象|现状|报错信息|错误现象)$/i },
  { kind: 'expected', label: '预期结果', pattern: /^(?:预期结果|期望结果|期望效果|正确结果|预期表现|目标效果|需求说明|修改要求|改造目标)$/i },
  { kind: 'context', label: '背景与范围', pattern: /^(?:背景|业务背景|涉及模块|影响范围|环境信息|测试环境)$/i },
  { kind: 'note', label: '补充备注', pattern: /^(?:备注|补充说明|注意事项|附件说明)$/i }
]

const INLINE_SECTION_RULES: readonly SectionRule[] = [
  { kind: 'repro', label: '操作路径', pattern: /^(?:操作步骤|复现步骤|复现路径|操作路径|重现步骤|测试步骤|路径)\s*[：:]\s*(.+)$/i },
  { kind: 'actual', label: '实际结果', pattern: /^(?:实际结果|当前结果|当前现象|异常现象|问题描述|问题现象|现状|报错信息)\s*[：:]\s*(.+)$/i },
  { kind: 'expected', label: '预期结果', pattern: /^(?:预期结果|期望结果|期望效果|正确结果|预期表现|目标效果|需求说明|修改要求)\s*[：:]\s*(.+)$/i },
  { kind: 'context', label: '背景与范围', pattern: /^(?:背景|业务背景|涉及模块|影响范围|环境信息|测试环境)\s*[：:]\s*(.+)$/i },
  { kind: 'note', label: '补充备注', pattern: /^(?:备注|补充说明|注意事项)\s*[：:]\s*(.+)$/i }
]

/** 将 Jira / 禅道常见的 HTML 片段与 Jira Wiki 语法忠实转换为标准 GFM Markdown，不凭空猜测固定模板。 */
export function cleanMarkupToText(raw: string | null | undefined): string {
  if (!raw) return ''
  let text = raw.replace(/\r\n/g, '\n')
  // 保留 <a href="url">label</a> 中的标题与链接
  text = text.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi, (_m, href: string, inner: string) => {
    const label = inner.replace(/<[^>]+>/g, '').trim()
    return label && label !== href ? `[${label}](${href})` : href
  })
  // Jira Wiki 代码块 {code:lang}...{code} / {noformat}...{noformat} → 标准 Markdown 围栏代码
  text = text.replace(/\{code(?::([^}\r\n]+))?\}\n?([\s\S]*?)\n?\{code\}/gi, (_m, meta: string | undefined, body: string) => {
    const langMatch = meta?.match(/(?:language=)?([a-z0-9_+#-]+)/i)
    const lang = langMatch && !/^(?:title|borderStyle|bgColor)$/i.test(langMatch[1]) ? langMatch[1] : ''
    return `\n\`\`\`${lang}\n${body.trimEnd()}\n\`\`\`\n`
  })
  text = text.replace(/\{noformat\}\n?([\s\S]*?)\n?\{noformat\}/gi, (_m, body: string) => `\n\`\`\`\n${body.trimEnd()}\n\`\`\`\n`)
  // Jira Wiki 引用 {quote}...{quote} → 标准 Markdown 引用
  text = text.replace(/\{quote\}\n?([\s\S]*?)\n?\{quote\}/gi, (_m, body: string) => {
    const quoted = body.trim().split('\n').map((line) => `> ${line}`).join('\n')
    return `\n${quoted}\n`
  })
  // 清理 Jira 颜色 / 面板宏标记但保留内容
  text = text.replace(/\{(?:color|panel)(?::[^}]*)?\}/gi, '')
  // Jira Wiki 链接 [标题|https://...] → [标题](https://...)
  text = text.replace(/\[([^\]|]+)\|(https?:\/\/[^\]]+)\]/gi, '[$1]($2)')
  // Jira Wiki 标题 h1. ~ h6. → # ~ ######
  text = text.replace(/^\s*h([1-6])\.\s+(.+)$/gim, (_m, level: string, heading: string) => `${'#'.repeat(Number(level))} ${heading.trim()}`)
  // Jira Wiki 内联等宽 {{code}} → `code`
  text = text.replace(/\{\{([^}\r\n]+)\}\}/g, '`$1`')
  // Jira Wiki 内嵌图片 !image.png|thumbnail! 已有独立附件画廊展示，移除孤立占位行
  text = text.replace(/^\s*!([^!\r\n|]+?\.(?:png|jpe?g|gif|webp))(?:\|[^!\r\n]*)?!\s*$/gim, '')
  text = text.replace(/!([^!\r\n|]+?\.(?:png|jpe?g|gif|webp))(?:\|[^!\r\n]*)?!/gi, '')
  // HTML 常见语义标签忠实映射为 Markdown
  text = text.replace(/<\s*h([1-6])\b[^>]*>([\s\S]*?)<\/\s*h\1\s*>/gi, (_m, level: string, inner: string) => `\n${'#'.repeat(Number(level))} ${inner.replace(/<[^>]+>/g, '').trim()}\n`)
  text = text.replace(/<\s*(?:strong|b)\b[^>]*>([\s\S]*?)<\/\s*(?:strong|b)\s*>/gi, '**$1**')
  text = text.replace(/<\s*code\b[^>]*>([\s\S]*?)<\/\s*code\s*>/gi, '`$1`')
  text = text.replace(/<\s*br\s*\/?>/gi, '\n')
  text = text.replace(/<\/\s*(?:p|div|li|tr)\s*>/gi, '\n')
  text = text.replace(/<\s*li\b[^>]*>/gi, '- ')
  text = text.replace(/<[^>]+>/g, '')
  text = text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
  // Jira 表头 ||Col1||Col2|| 转为 GFM 表格头
  const rawLines = text.split('\n')
  const normalizedLines: string[] = []
  for (const line of rawLines) {
    if (/^\s*[-*•]\s*$/.test(line)) continue
    if (/^\s*\|\|.+\|\|\s*$/.test(line)) {
      const cells = line.trim().slice(2, -2).split('||').map((c) => c.trim())
      normalizedLines.push(`| ${cells.join(' | ')} |`)
      normalizedLines.push(`| ${cells.map(() => '---').join(' | ')} |`)
      continue
    }
    normalizedLines.push(line)
  }
  return normalizedLines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** 去除中文姓名间常见空格（如 "马 维" → "马维"）。 */
export function compactPersonName(name: string): string {
  return name.trim().replace(/([\u4e00-\u9fa5])\s+([\u4e00-\u9fa5])/g, '$1$2')
}

/** 识别 GitLab / GitHub / Gitee 等代码托管机器人自动回写的 Commit / MR 评论，完整提取仓库、分支与提交说明。 */
export function parseCodeActivityFromComment(comment: ExternalWorkComment): ExternalCodeActivity | null {
  const body = comment.body.trim()
  if (!body) return null
  const authorLower = `${comment.author} ${comment.authorKey ?? ''}`.toLowerCase()
  const isGitMention =
    /\bmentioned this issue in\b/i.test(body) ||
    /(?:\/-\/commit\/|\/-\/merge_requests\/|\/commit\/|\/pull\/)/i.test(body)
  if (!isGitMention) return null
  if (!authorLower.includes('git') && !/\bmentioned this issue in\b/i.test(body)) return null

  const links = [...body.matchAll(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g)].map((m) => ({
    label: m[1].trim(),
    url: m[2].trim()
  }))

  const commitLink = links.find((item) => /\/(?:-\/)?commit\/([0-9a-f]{7,40})/i.test(item.url))
  const mrLink = links.find((item) => /\/(?:-\/merge_requests|pull)\/(\d+)/i.test(item.url))
  const branchLink = links.find((item) => /\/(?:-\/)?tree\/[^?#\s)]+/i.test(item.url))
  const targetLink = commitLink ?? mrLink
  const rawUrlFallback = targetLink?.url ?? body.match(/https?:\/\/[^\s)]+\/(?:-\/commit|-\/merge_requests|commit|pull)\/[^\s)]+/i)?.[0]
  if (!rawUrlFallback) return null

  const kind: ExternalCodeActivity['kind'] = commitLink || /\/commit\//i.test(rawUrlFallback) ? 'commit' : 'mr'
  const shaMatch = rawUrlFallback.match(/\/commit\/([0-9a-f]{7,40})/i)
  const mrMatch = rawUrlFallback.match(/\/(?:merge_requests|pull)\/(\d+)/i)
  const refLabel = shaMatch ? shaMatch[1].slice(0, 8) : mrMatch ? `!${mrMatch[1]}` : 'code'

  // 显式识别 `of [仓库名](url)` 和 `on branch [分支名](url)`，避免将分支名误当成仓库名
  const ofRepoMatch = body.match(/\bof\s+\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/i)
  const onBranchMatch = body.match(/\bon\s+branch\s+\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/i)
  const branchFromText = onBranchMatch?.[1]?.trim() || branchLink?.label || null

  const excludedUrls = new Set<string>([rawUrlFallback])
  if (branchLink) excludedUrls.add(branchLink.url)
  if (onBranchMatch?.[2]) excludedUrls.add(onBranchMatch[2])
  const candidateLinks = links.filter((item) => !excludedUrls.has(item.url))

  const actorFromLink = candidateLinks[0]?.label
  const repoFromLink = ofRepoMatch?.[1]?.trim() || (candidateLinks.length > 1 ? candidateLinks.at(-1)?.label : undefined)
  const repoFromUrl = rawUrlFallback.match(/^https?:\/\/[^/]+\/([^?#]+?)(?:\/-\/|\/commit\/|\/pull\/)/i)?.[1]
  const author = compactPersonName(actorFromLink || comment.author || '开发者')
  const repo = (repoFromLink || repoFromUrl || '代码仓库').trim().slice(0, 240)
  const branch = branchFromText ? branchFromText.slice(0, 200) : null

  // 提取冒号/换行后的提交说明（清洗后 {quote}...{quote} 已转为独立行）
  const rawLines = body.split('\n').map((line) => line.trim()).filter(Boolean)
  let message: string | null = null
  if (rawLines.length > 1) {
    const tail = rawLines.slice(1).join(' ').replace(/^>\s*/, '').trim()
    if (tail && !/^https?:\/\//i.test(tail)) message = tail.slice(0, 400)
  } else {
    const colonTail = body.match(/\):\s*(.+)$/)?.[1]?.trim()
    if (colonTail) message = colonTail.slice(0, 400)
  }

  const hostLower = rawUrlFallback.toLowerCase()
  const source: ExternalCodeActivity['source'] = hostLower.includes('github.com')
    ? 'github'
    : hostLower.includes('gitee.com')
      ? 'gitee'
      : authorLower.includes('gitlab') || rawUrlFallback.includes('/-/')
        ? 'gitlab'
        : 'generic'

  return {
    id: `code-${comment.id}`,
    source,
    kind,
    author: author.slice(0, 200),
    repo,
    branch,
    refLabel,
    url: rawUrlFallback.slice(0, 2048),
    message,
    summary: (message || (kind === 'commit'
      ? `${author} 在 ${repo} 提交了代码 ${refLabel}`
      : `${author} 在 ${repo} 关联了合并请求 ${refLabel}`)).slice(0, 300),
    at: comment.updatedAt ?? comment.createdAt
  }
}

/** 将评论流拆分为「人工评论」与「代码托管自动回写活动」。 */
export function partitionComments(comments: readonly ExternalWorkComment[]): {
  humanComments: ExternalWorkComment[]
  codeActivities: ExternalCodeActivity[]
} {
  const humanComments: ExternalWorkComment[] = []
  const codeActivities: ExternalCodeActivity[] = []
  for (const comment of comments) {
    const parsed = parseCodeActivityFromComment(comment)
    if (parsed) {
      codeActivities.push(parsed)
    } else {
      humanComments.push(comment)
    }
  }
  return {
    humanComments,
    codeActivities: codeActivities.slice(-30).reverse()
  }
}

export function classifyDocProvider(urlString: string): ExternalDocReference['provider'] | null {
  let url: URL
  try { url = new URL(urlString) } catch { return null }
  if (!['http:', 'https:'].includes(url.protocol)) return null
  const host = url.hostname.toLowerCase()
  const path = url.pathname.toLowerCase()
  // 忽略裸图片附件 URL
  if (/\.(?:png|jpe?g|gif|webp|svg|ico)$/i.test(path)) return null
  if (
    host.includes('feishu.cn') ||
    host.includes('larkoffice.com') ||
    host.includes('larksuite.com') ||
    (host.includes('doubao.com') && /^\/(?:docx|wiki|sheets|base|slides)\//.test(path))
  ) {
    return 'feishu'
  }
  if (host.includes('dingtalk.com') && (host.includes('alidocs') || host.includes('docs'))) {
    return 'dingtalk'
  }
  if (host.includes('yuque.com')) return 'yuque'
  if (path.includes('/wiki/spaces/') || path.includes('/pages/viewpage.action')) return 'confluence'
  // 支持全部有效外部网页/文档/GitLab MR 与文件外链生成图四风格摘要卡
  return 'generic'
}

function docTitleFallback(provider: ExternalDocReference['provider'], urlString: string): string {
  const providerNames: Record<ExternalDocReference['provider'], string> = {
    feishu: '飞书云文档',
    dingtalk: '钉钉文档',
    yuque: '语雀文档',
    confluence: 'Confluence 文档',
    generic: '外部文档'
  }
  try {
    const url = new URL(urlString)
    const segments = url.pathname.split('/').filter(Boolean)
    const last = segments.at(-1)
    if (last && last.length >= 4 && last.length <= 48) {
      return `${providerNames[provider]} · ${decodeURIComponent(last).slice(0, 32)}`
    }
  } catch { /* fallback below */ }
  return providerNames[provider]
}

function extractUrlLinks(
  text: string,
  source: 'description' | 'comment',
  sourceAuthor: string | null,
  sourceAt: number | null,
  seen: Set<string>
): ExternalDocReference[] {
  if (!text) return []
  const docs: ExternalDocReference[] = []
  const matches = text.matchAll(URL_REGEX)
  for (const match of matches) {
    const rawUrl = match[0].replace(/[.,;!?，。；！？、]+$/, '')
    if (seen.has(rawUrl)) continue
    const provider = classifyDocProvider(rawUrl)
    if (!provider) continue
    seen.add(rawUrl)
    const before = text.slice(Math.max(0, (match.index ?? 0) - 96), match.index ?? 0)
    const mdTitle = before.match(/\[([^\]\n]{2,80})\]\($/)?.[1]?.trim()
    const parenTitle = !mdTitle
      ? before.match(/([^\n(（【：:]{2,60})\s*[（(]\s*$/)?.[1]?.replace(/^(?:详见|请见|参考|见|文档|链接)\s*/i, '').trim()
      : undefined
    const picked = mdTitle || parenTitle
    const title = (picked && !/^https?:\/\//i.test(picked) ? picked : docTitleFallback(provider, rawUrl)).slice(0, 240)
    docs.push({
      id: `doc-${docs.length + seen.size}`,
      provider,
      title,
      url: rawUrl,
      source,
      sourceAuthor,
      sourceAt
    })
  }
  return docs
}

/** 从工单正文与人工评论中自动提取全部外部文档/网页链接引用（自动排除代码托管机器人评论，避免与代码提交区重复）。 */
export function extractExternalDocReferences(
  descriptionText: string,
  comments: readonly ExternalWorkComment[]
): ExternalDocReference[] {
  const { humanComments } = partitionComments(comments)
  const seen = new Set<string>()
  const result: ExternalDocReference[] = [
    ...extractUrlLinks(descriptionText, 'description', null, null, seen)
  ]
  for (const comment of humanComments) {
    const found = extractUrlLinks(comment.body, 'comment', comment.author || null, comment.updatedAt ?? comment.createdAt, seen)
    result.push(...found)
    if (result.length >= 50) break
  }
  return result.slice(0, 50)
}

/** 识别公司测试/产品常用中文工单模板（操作路径 / 实际结果 / 预期结果），避免孤立小标题进入简报与清单。 */
export function parseStructuredDescription(descriptionText: string): {
  sections: ExternalWorkStructuredSection[]
  looseLines: string[]
} {
  const rawLines = descriptionText
    .split('\n')
    .map((line) => line.replace(/^[-*•\s]+/, '').replace(/^[#]+\s*/, '').trim())
    .filter((line) => line.length > 0 && !/^\[截图：.+\]$/.test(line) && !/^https?:\/\/\S+$/.test(line))

  const sections: ExternalWorkStructuredSection[] = []
  const looseLines: string[] = []
  let activeSection: ExternalWorkStructuredSection | null = null

  const pushToSection = (kind: ExternalWorkStructuredSection['kind'], label: string, text: string): void => {
    const normalized = text.replace(/^\d+[.、)\s]+/, '').trim()
    if (!normalized) return
    const existing = sections.find((sec) => sec.kind === kind)
    if (existing) {
      if (existing.items.length < 8) existing.items.push(normalized.slice(0, 600))
      activeSection = existing
    } else {
      const created: ExternalWorkStructuredSection = { kind, label, items: [normalized.slice(0, 600)] }
      sections.push(created)
      activeSection = created
    }
  }

  for (const line of rawLines) {
    const strippedHeading = line.replace(/[：:]+$/, '').trim()
    const standalone = SECTION_RULES.find((rule) => rule.pattern.test(strippedHeading))
    if (standalone) {
      const existing = sections.find((sec) => sec.kind === standalone.kind)
      activeSection = existing ?? { kind: standalone.kind, label: standalone.label, items: [] }
      if (!existing) sections.push(activeSection)
      continue
    }

    const inlineRule = INLINE_SECTION_RULES.find((rule) => rule.pattern.test(line))
    if (inlineRule) {
      const matched = line.match(inlineRule.pattern)?.[1]?.trim() ?? ''
      pushToSection(inlineRule.kind, inlineRule.label, matched)
      continue
    }

    // 首行若形如 "药库库存管理 -> 采购入库 -> 新增采购入库"，自动识别为操作路径
    if (!activeSection && /(?:->|→|》|>)/.test(line) && line.length <= 140) {
      pushToSection('repro', '操作路径', line.replace(/\s*->\s*/g, ' → '))
      continue
    }

    if (activeSection) {
      const cleaned = line.replace(/^\d+[.、)\s]+/, '').trim()
      if (cleaned && activeSection.items.length < 8) {
        activeSection.items.push(cleaned.slice(0, 600))
      }
    } else {
      looseLines.push(line.replace(/^\d+[.、)\s]+/, '').trim())
    }
  }

  // 丢弃没有实际正文的空标题分组（如仅有「预期结果」四个字而后面没写内容）
  const populated = sections.filter((sec) => sec.items.length > 0).slice(0, 6)
  return { sections: populated, looseLines }
}

/** 生成卡片与抽屉用的真实信号徽章（区分人工评论与代码提交，不做虚假推导）。 */
export function buildExternalWorkSignals(input: {
  descriptionText: string
  comments: readonly ExternalWorkComment[]
  attachments: readonly ExternalWorkAttachment[]
  externalDocs: readonly ExternalDocReference[]
  statusCategory?: string
  nowMs?: number
}): ExternalWorkSignal[] {
  const signals: ExternalWorkSignal[] = []
  const { humanComments, codeActivities } = partitionComments(input.comments)

  if (codeActivities.length > 0) {
    signals.push({
      kind: 'code_linked',
      label: input.statusCategory === 'todo' ? '已提交代码' : `代码提交 ${codeActivities.length}`,
      tone: 'success'
    })
  }
  const feishuCount = input.externalDocs.filter((doc) => doc.provider === 'feishu').length
  const otherDocCount = input.externalDocs.length - feishuCount
  if (feishuCount > 0) {
    signals.push({ kind: 'external_doc', label: `飞书文档 ${feishuCount}`, tone: 'info' })
  } else if (otherDocCount > 0) {
    signals.push({ kind: 'external_doc', label: `外链文档 ${otherDocCount}`, tone: 'info' })
  }
  const imageCount = input.attachments.filter((att) => att.isImage).length
  if (imageCount > 0) {
    signals.push({ kind: 'attachment_image', label: `截图 ${imageCount}`, tone: 'neutral' })
  }
  const now = input.nowMs ?? Date.now()
  const latestHuman = humanComments.at(-1)
  const latestHumanAt = latestHuman?.updatedAt ?? latestHuman?.createdAt ?? null
  if (latestHumanAt && now - latestHumanAt <= 48 * 3600 * 1000) {
    signals.push({ kind: 'recent_comment', label: '近期评论', tone: 'warning' })
  }
  if (input.descriptionText.trim().length < 24 && input.externalDocs.length === 0 && imageCount === 0) {
    signals.push({ kind: 'conflict_hint', label: '正文待补充', tone: 'warning' })
  }
  return signals.slice(0, 6)
}

function splitMeaningfulLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.replace(/^[-*•\d.)、\s]+/, '').trim())
    .filter((line) => line.length >= 4 && !/^https?:\/\/\S+$/.test(line) && !/^\[截图：.+\]$/.test(line))
}

/** 基于工单真实正文、人工评论、代码提交与附件，无虚构地提炼 v3 作战简报。 */
export function synthesizeWorkItemBrief(input: {
  title: string
  descriptionText: string
  comments: readonly ExternalWorkComment[]
  attachments: readonly ExternalWorkAttachment[]
  externalDocs: readonly ExternalDocReference[]
}): { brief: ExternalWorkBrief; codeActivities: ExternalCodeActivity[] } {
  const { humanComments, codeActivities } = partitionComments(input.comments)
  const { sections: structuredSections, looseLines } = parseStructuredDescription(input.descriptionText)
  const summaryPoints: ExternalWorkBrief['summaryPoints'] = []

  // 若正文无结构化模板，则从散文行提取要点；已有结构化对比块时不重复刷屏
  if (structuredSections.length === 0) {
    for (const line of looseLines.slice(0, 4)) {
      if (line.length < 4) continue
      summaryPoints.push({ text: line.slice(0, 260), sourceLabel: '正文', sourceKind: 'description' })
    }
  } else {
    for (const line of looseLines.slice(0, 2)) {
      if (line.length < 4) continue
      summaryPoints.push({ text: line.slice(0, 260), sourceLabel: '正文', sourceKind: 'description' })
    }
  }

  // 只提炼真实人工评论，过滤掉 GitLab 自动回写的机器通知
  const recentHuman = [...humanComments].slice(-3).reverse()
  for (const comment of recentHuman) {
    const firstLine = splitMeaningfulLines(comment.body)[0]
    if (!firstLine) continue
    summaryPoints.push({
      text: firstLine.slice(0, 260),
      sourceLabel: comment.author ? `评论 · ${compactPersonName(comment.author)}` : '评论',
      sourceKind: 'comment'
    })
    if (summaryPoints.length >= 5) break
  }

  if (summaryPoints.length === 0 && structuredSections.length === 0) {
    summaryPoints.push({
      text: `远端工单正文暂无详细说明（标题「${input.title}」），建议先核对附件或向报告人确认验收口径。`,
      sourceLabel: '工单事实',
      sourceKind: 'description'
    })
  }

  const latestHuman = humanComments.at(-1)
  const changeNotice: ExternalWorkBrief['changeNotice'] = latestHuman
    ? {
        title: `最新评论动态${latestHuman.author ? ` · ${compactPersonName(latestHuman.author)}` : ''}`,
        detail: cleanMarkupToText(latestHuman.body).slice(0, 280) || '(空白评论)',
        author: latestHuman.author ? compactPersonName(latestHuman.author) : null,
        at: latestHuman.updatedAt ?? latestHuman.createdAt
      }
    : null

  // 仅提取工单正文中真实书写的待办勾选行（如 "- [ ] ..."），绝不机械把普通正文或小标题拼成假清单
  const checklist: ExternalWorkBrief['checklist'] = []
  for (const rawLine of input.descriptionText.split('\n')) {
    const match = rawLine.match(/^\s*[-*•]?\s*\[[ xX]?\]\s*(.+)$/)
    const content = match?.[1]?.trim()
    if (content && content.length >= 2) {
      checklist.push({ id: `task-${checklist.length + 1}`, text: content.slice(0, 240) })
      if (checklist.length >= 12) break
    }
  }

  const actualSec = structuredSections.find((sec) => sec.kind === 'actual')
  const expectedSec = structuredSections.find((sec) => sec.kind === 'expected')

  const hasVisualOrDocEvidence =
    input.attachments.some((att) => att.isImage) || input.externalDocs.length > 0

  const openQuestions: ExternalWorkBrief['openQuestions'] = []
  if (input.descriptionText.trim().length < 24 && humanComments.length === 0 && !hasVisualOrDocEvidence) {
    openQuestions.push({
      question: '工单正文较简短，建议确认验收口径',
      reason: '当前描述较短且暂无截图或文档补充，可直接向报告人确认细节。',
      draftReply: `你好，关于「${input.title}」工单描述较简短，麻烦补充一下具体改动页面、预期效果或关联文档链接，确认后我尽快处理。`
    })
  } else if (actualSec && !expectedSec && humanComments.length === 0 && input.externalDocs.length === 0) {
    openQuestions.push({
      question: '工单未填写「预期结果」，建议确认验收标准',
      reason: '正文中已描述当前异常现象，但预期交互或业务规则为空。',
      draftReply: `你好，关于「${input.title}」已看到异常现象，请问正常情况下预期的展示/交互规则是什么？确认后我按该口径修复验证。`
    })
  }

  return {
    brief: {
      summaryPoints: summaryPoints.slice(0, 10),
      structuredSections,
      changeNotice,
      checklist: checklist.slice(0, 8),
      openQuestions
    },
    codeActivities
  }
}
