import { lessonSuggestionSchema, type LessonSuggestion } from '../../../../shared/team-lessons'
import { teamRelativePathSchema } from '../../../../shared/team-platform'

const precision = /^(?<action>[\p{L}\p{N}][\p{L}\p{N} /_-]{1,119}?)(?:需要|必须|应当|应|须|要)?(?:保留|留|精确到|显示)\s*(?<digits>\d{1,2})\s*位(?<unit>小数)?$/u

const NOISE_ONLY_PATTERN = /^(?:ok(?:ay)?|lgtm|looks good(?: to me)?|thanks?(?: you)?|got it|nice|good|yes|no|sure|done|好的+|收到+|谢谢+|感谢+|可以+|没问题+|不错+|赞+|行吧?|好滴+|嗯+|继续+|辛苦了?|明白+|了解了?)$/iu
const ONE_OFF_COMMAND_PATTERN = /^(?:帮我|请你?|麻烦)?(?:把|将)?(?:第\s*\d+\s*行|这行|这里|上面|下面|这个)?(?:按钮|文字|颜色|标题|日志|console\.log|注释)?(?:删掉|删除|改蓝|改红|改绿|改大|改小|加个日志|重新跑(?:一遍|一下)?测试|跑一下测试|提交一下?代码|推一下代码|刷新一下)(?:吧|啊|呀|吗)?$/u
const QUESTION_START_PATTERN = /^(?:为什么|为啥|怎么回事|是怎么|是不是|能否|可不可以|请问|what\s+is|why\s+(?:is|does|did)|how\s+(?:do|does|to))/iu
const PII_OR_SECRET_PATTERN = /(?:[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|(?<!\d)1[3-9]\d{9}(?!\d)|(?<!\d)\d{17}[\dXx](?!\d)|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----|(?<![\p{L}\p{N}_])(?:sk|pk)_(?:live|test|proj)?[A-Za-z0-9_-]{12,}|(?<![\p{L}\p{N}_])sk-[A-Za-z0-9_-]{16,}|(?<![\p{L}\p{N}_])ghp_[A-Za-z0-9]{20,}|(?<![\p{L}\p{N}_])glpat-[A-Za-z0-9_-]{16,}|\bBearer\s+[A-Za-z0-9._-]{12,}|(?:password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*['"]?[A-Za-z0-9._!@#$%^&*-]{6,})/iu
const NORMATIVE_SIGNAL_PATTERN = /(?:必须|严禁|禁止|不要|别再|不能|不得|不允许|务必|一律|统一|始终|优先|规范|约定|原则|切忌|切勿|避免|注意不要|默认应当?|应该先|只能(?:通过|用|走)|改成?统一|(?<![不别])要(?:统一|先|走)|不是.{1,24}而是|别用.{1,24}(?:改用|要用|走)|must\b|never\b|always\b|do\s+not\b|don't\b|avoid\b|should\s+(?:always|never)|instead\s+of\b|prefer\s+.+\s+over\b)/iu
const CONVERSATIONAL_PREFIX_PATTERN = /^(?:(?:下次|以后|今后|每次)?(?:请|务必|一定)?(?:注意|记住|切记|留意|纠正一下|不对|错了)[:：，,\s]*)+/u

function formatReadableFeedback(feedback: string): string {
  return feedback.trim().replace(/[ \t\r\n]+/g, ' ')
}

function precisionActions(action: string): string[] {
  const measurement = /(?:进价|单价|售价|金额|数量|比率)$/.exec(action)?.[0]
  if (!measurement) return [action]
  return action.split(/[与和及]/).map(part => part.trim()).filter(Boolean)
    .map(part => part.endsWith(measurement) ? part : `${part}${measurement}`)
}

function precisionClause(clause: string) {
  const match = precision.exec(clause)?.groups
  if (!match || /(?:不要|无需|不必|不应|不得|未|能否|是否|怎么|怎样|改成)/u.test(match.action)) return undefined
  return { clause, action: match.action.trim(), digits: match.digits, unit: match.unit }
}

function splitCleanItems(raw: string, limit: number): string[] {
  const items = new Set<string>()
  for (const part of raw.split(/[、,，/]|(?:\s+(?:and|or)\s+)|(?:和|及|以及)/u)) {
    const cleaned = part.trim().replace(/^["'“”‘’「」]+|["'“”‘’「」。.；;]+$/g, '').trim()
    if (cleaned.length < 2 || cleaned.length > 80) continue
    items.add(cleaned)
    if (items.size >= limit) break
  }
  return [...items]
}

function extractExclusions(normalized: string): { core: string; exclusions: string[] } {
  const found: string[] = []
  let core = normalized
  const patterns = [
    /(?:[,，;；\s]+)?([^,，。;；\n]{2,60}?)除外(?=$|[。;；\n])/gu,
    /(?:[,，;；\s]+)?(?:除了?|除开|不含|不包括|不适用于?|跳过|豁免)\s*([^。;；\n]{2,80}?)(?=$|[。;；\n])/gu,
    /(?:[,;\s]+)?\b(?:except(?:\s+for)?|excluding|unless(?:\s+in)?)\s+([^.;\n]{2,80}?)(?=$|[.;\n])/giu,
  ]
  for (const pattern of patterns) {
    core = core.replace(pattern, (_whole, captured: string) => {
      found.push(...splitCleanItems(captured, 8))
      return ''
    })
  }
  const exclusions = [...new Set(found)].slice(0, 8)
  return { core: core.replace(/[,，;；\s]+$/g, '').trim(), exclusions }
}

function extractConditionalActions(core: string): string[] {
  const actions = new Set<string>()
  const cnMatches = core.matchAll(/(?:^|[，,;；\s])(?:当|在|对|针对|处理|执行|进行|写|调用|开发|修改)?([\p{L}\p{N}_/-]{2,18}?)(?:时|前|后|之前|之后|期间|场景下?)(?=[，,：:\s]|必须|严禁|禁止|不要|不得|不能|应|须|需)/gu)
  for (const match of cnMatches) {
    const candidate = match[1]?.trim()
    if (!candidate || /^(?:所有|一切|任何|每次|下次|以后|今后|这里|这个|当前)$/u.test(candidate)) continue
    actions.add(candidate)
    if (actions.size >= 6) return [...actions]
  }
  const enMatches = core.matchAll(/\b(?:when|before|after|during)\s+([a-z0-9 _/-]{3,32}?)(?=[,.;:\s]|must|never|always|should|do\s+not)/giu)
  for (const match of enMatches) {
    const candidate = match[1]?.trim()
    if (candidate) actions.add(candidate)
    if (actions.size >= 6) break
  }
  return [...actions]
}

function buildRuleTitle(core: string): string {
  const stripped = core
    .replace(CONVERSATIONAL_PREFIX_PATTERN, '')
    .split(/[\r\n。;!；]+/)
    .map(part => part.trim())
    .find(Boolean) ?? core
  const compact = stripped.replace(/\s+/g, ' ').replace(/[。；;，,！!]+$/g, '').trim()
  if (compact.length <= 60) return compact
  const cut = compact.slice(0, 60)
  const breakAt = Math.max(cut.lastIndexOf('，'), cut.lastIndexOf(' '), cut.lastIndexOf('；'))
  return (breakAt >= 20 ? cut.slice(0, breakAt) : cut).trim()
}

function extractGeneralCorrection(feedback: string): { title: string; text: string; actions: string[]; exclusions: string[] } | undefined {
  const readable = formatReadableFeedback(feedback)
  const normalized = readable.normalize('NFKC')
  const meaningful = normalized.replace(/[\p{P}\p{S}\s]+/gu, '')
  if (meaningful.length < 6 || readable.length > 2000) return undefined
  if (NOISE_ONLY_PATTERN.test(meaningful) || ONE_OFF_COMMAND_PATTERN.test(normalized)) return undefined
  if (PII_OR_SECRET_PATTERN.test(normalized)) return undefined

  const hasNormative = NORMATIVE_SIGNAL_PATTERN.test(normalized)
  const isPureQuestion = (/[?？]$/.test(normalized) || QUESTION_START_PATTERN.test(normalized)) && !hasNormative
  if (isPureQuestion || !hasNormative) return undefined

  const { core: readableCore, exclusions } = extractExclusions(readable)
  const { core: normalizedCore } = extractExclusions(normalized)
  if (readableCore.length < 4) return undefined
  const title = buildRuleTitle(readableCore)
  if (!title) return undefined
  return { title, text: readable, actions: extractConditionalActions(normalizedCore), exclusions }
}

/** Only derive scope from a statement the author can compare with the original correction. */
function correctionTerms(feedback: string): { title?: string; text: string; actions: string[]; exclusions: string[] } | undefined {
  const segments = feedback.normalize('NFKC').split(/[\r\n。;!]+/).map(item => item.trim()).filter(Boolean)
  const marked = (label: RegExp): string | undefined => segments.find(segment => label.test(segment))?.replace(label, '').trim()
  const rule = marked(/^规则\s*[:：]\s*/)
  const actions = marked(/^适用(?:动作|范围)?\s*[:：]\s*/)
  const exclusions = marked(/^(?:排除(?:条件|动作)?|不适用)\s*[:：]\s*/)
  const splitTerms = (value: string): string[] => [...new Set(value.split(/[，,、]+/).map(item => item.trim()).filter(Boolean))]
  if (rule && actions) return { text: rule, actions: splitTerms(actions), exclusions: splitTerms(exclusions ?? '') }

  const clauses = segments.flatMap(segment => segment.split(/,+/u)).map(clause => clause.trim()).filter(Boolean)
  const first = precisionClause(clauses[0] ?? '')
  if (first?.unit) {
    const matches = [first]
    for (const clause of clauses.slice(1)) {
      const match = precisionClause(clause)
      if (match) matches.push(match)
      else if (/(?:保留|精确到|显示)\s*\d/u.test(clause)) return undefined
    }
    const related: string[] = [], excluded: string[] = [], statements: string[] = []
    for (const { clause, action, digits } of matches) {
      if (digits === first.digits) {
        related.push(action)
        statements.push(clause)
      } else excluded.push(action)
    }
    if (excluded.some(action => related.includes(action))) return undefined
    return { text: statements.join('；'), actions: [...new Set(related.flatMap(precisionActions))], exclusions: [...new Set(excluded)] }
  }

  return extractGeneralCorrection(feedback)
}

function scopedPaths(changedFiles: readonly string[]): string[] {
  const paths = new Set<string>()
  for (const file of changedFiles) {
    if (!teamRelativePathSchema.safeParse(file).success || /[\\*?{}()[\]!]/.test(file) || file.includes('\uFFFD')) continue
    const slash = file.lastIndexOf('/')
    const pattern = slash >= 0 ? `${file.slice(0, slash)}/**` : file
    if (pattern.length <= 300) paths.add(pattern)
    if (paths.size > 32) return []
  }
  return [...paths].sort()
}

export function suggestCorrectionLesson(input: {
  key: string; feedback: string; repositoryId: string | undefined; changedFiles: readonly string[]
}): LessonSuggestion | undefined {
  const terms = correctionTerms(input.feedback)
  if (!terms) return undefined
  const title = terms.title ?? terms.actions[0]
  if (!title) return undefined
  const result = lessonSuggestionSchema.safeParse({
    key: input.key, title, text: terms.text,
    applicability: { modules: [], stages: [], taskTypeIds: [], paths: scopedPaths(input.changedFiles),
      repos: input.repositoryId && input.repositoryId.length <= 120 ? [input.repositoryId] : [], actions: terms.actions, exclusions: terms.exclusions },
  })
  return result.success ? result.data : undefined
}
