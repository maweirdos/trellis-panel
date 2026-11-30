import { stripConversationAgentWirePrefix } from '../../../shared/conversation/agent-binding'
import {
  OPEN_ARTIFACT_TYPE_CATALOG,
  parseArtifactsSlashCommand as parseRawArtifactsSlashCommand,
  type OpenArtifactIntentInput,
  type OpenArtifactIntentSuggestion,
  type ParsedArtifactsSlashCommand
} from '../../../shared/open-artifact'

export function parseArtifactsSlashCommand(text: string): ParsedArtifactsSlashCommand | null {
  const { body, offset } = stripConversationAgentWirePrefix(text)
  const parsed = parseRawArtifactsSlashCommand(body)
  if (!parsed || offset === 0) return parsed
  return {
    ...parsed,
    start: parsed.start + offset,
    end: parsed.end + offset,
    commandStart: parsed.commandStart + offset,
    commandEnd: parsed.commandEnd + offset,
    ...(parsed.subcommandStart !== undefined ? { subcommandStart: parsed.subcommandStart + offset } : {}),
    ...(parsed.subcommandEnd !== undefined ? { subcommandEnd: parsed.subcommandEnd + offset } : {}),
  }
}

interface IntentRule {
  readonly type: string
  readonly strongPatterns: readonly RegExp[]
  readonly mediumPatterns: readonly RegExp[]
  readonly title: string
  readonly reason: string
}

const CREATION_VERBS_RE = /(创建|生成|制作|设计|画一个|画份|画张|做一个|做份|做套|写一份|起草|搭建|输出|整理一份|帮我做|帮我画|帮我设计|build|create|design|make|draft|generate)/iu

const CODE_DEBUG_SUPPRESS_RE = /(报错|堆栈|stack\s*trace|typescript|tsc|eslint|git\s+(?:diff|commit|rebase|merge|status)|单元测试|debug|排查|修\s*bug|修复.*错误|为什么编译失败)/iu

const INTENT_RULES: readonly IntentRule[] = [
  {
    type: 'design',
    strongPatterns: [
      /(网页设计|设计(?:一个|一款|套|份)?.*(?:网页|页面|界面|后台|首页|落地页|官网|原型|ui|app)|ui\s*设计|交互原型|高保真原型|页面原型|landing\s*page|ui\s*mockup|web\s*prototype)/iu
    ],
    mediumPatterns: [
      /(原型图|前端页面效果|设计稿|产品界面|dashboard\s*ui|界面布局)/iu
    ],
    title: '使用 Artifacts 网页设计画布',
    reason: '检测到界面/网页原型设计意图，可直接在右侧无限画布实时预览与交互修改。'
  },
  {
    type: 'slides',
    strongPatterns: [
      /(ppt|slides?|演示文稿|幻灯片|汇报\s*deck|路演.*稿|宣讲稿|分享.*ppt|presentation\s*deck)/iu
    ],
    mediumPatterns: [
      /(季度汇报|项目汇报|方案宣讲|演讲稿)/iu
    ],
    title: '使用 Artifacts 演示文稿（Slides）',
    reason: '检测到演示文稿/PPT 制作意图，支持分页预览、演讲者备注及 PPTX/PDF 导出。'
  },
  {
    type: 'whiteboard',
    strongPatterns: [
      /(白板|whiteboard|流程图|架构图|时序图|泳道图|脑暴图|思维导图|业务流程画布|diagram\s*board)/iu
    ],
    mediumPatterns: [
      /(梳理一下流程|画个图|画张图|关系图|状态流转图)/iu
    ],
    title: '使用 Artifacts 协同白板（Whiteboard）',
    reason: '检测到画图/流程梳理意图，可在无限白板中拖拽编辑并导出图片。'
  },
  {
    type: 'docs',
    strongPatterns: [
      /(活文档|交互式文档|需求文档|prd\s*文档|技术方案文档|产品规划文档|方案说明书|导出\s*(?:docx|word|pdf))/iu
    ],
    mediumPatterns: [
      /(写一份.*(?:方案|规范|说明书|报告)|整理成文档)/iu
    ],
    title: '使用 Artifacts 活文档（Docs）',
    reason: '检测到结构化长文档编写意图，支持多标签富文本编辑、修订对比与 DOCX/PDF 导出。'
  },
  {
    type: 'data',
    strongPatterns: [
      /(数据看板|可视化看板|统计仪表盘|analytics\s*dashboard|交互式图表)/iu
    ],
    mediumPatterns: [
      /(数据可视化|图表分析|柱状图|折线图)/iu
    ],
    title: '使用 Artifacts 数据看板（Data）',
    reason: '检测到数据可视化看板意图，支持交互筛选与多格式导出。'
  },
  {
    type: 'sheets',
    strongPatterns: [
      /(电子表格|排期表|预算表|对比表.*导出|spreadsheet|excel\s*表格|xlsx)/iu
    ],
    mediumPatterns: [
      /(做个表格|列个清单表)/iu
    ],
    title: '使用 Artifacts 电子表格（Sheets）',
    reason: '检测到电子表格制作意图，支持公式计算与 XLSX/CSV 导出。'
  },
  {
    type: 'design-system',
    strongPatterns: [
      /(设计系统|design\s*system|品牌规范|组件规范库|色彩与排版令牌)/iu
    ],
    mediumPatterns: [],
    title: '使用 Artifacts 设计系统（Design System）',
    reason: '检测到设计系统规范意图，可沉淀色彩、字体与组件标本并复用到设计与幻灯片。'
  }
]

function typeLabelOf(typeId: string): string {
  return OPEN_ARTIFACT_TYPE_CATALOG.find((item) => item.id === typeId)?.label ?? typeId
}

function isProductOrDesignRole(role?: string, name?: string): boolean {
  const haystack = `${role ?? ''} ${name ?? ''}`.toLowerCase()
  return /(product|pm|design|ui|ux|产品|设计|交互|视觉|前端)/iu.test(haystack)
}

/**
 * First-layer fast deterministic intent triage for D3 (lightweight confirmation card).
 * Never fires on short greetings, non-artifact slash commands, or code debugging prompts.
 */
export function detectLocalArtifactIntent(input: OpenArtifactIntentInput): OpenArtifactIntentSuggestion | null {
  const trimmed = input.text.trim()
  if (!trimmed) return null

  const slash = parseArtifactsSlashCommand(trimmed)
  if (slash) {
    const recommendedType = slash.type ?? 'design'
    return {
      matched: true,
      explicitCommand: true,
      recommendedType,
      typeLabel: typeLabelOf(recommendedType),
      title: `启用 /artifacts（${typeLabelOf(recommendedType)}）`,
      reason: '已识别 /artifacts 命令，将在右侧工作台实时打开并渲染产物。',
      confidence: 'high',
      promptBody: slash.body || trimmed,
      existingArtifacts: []
    }
  }

  // Do not hijack other slash commands or tiny inputs
  if (trimmed.startsWith('/') || trimmed.length < 4) return null

  // Suppress code debugging/troubleshooting queries in code mode unless explicitly mentioning slides/whiteboard/design mockup
  if (input.source === 'code' && CODE_DEBUG_SUPPRESS_RE.test(trimmed)) {
    return null
  }

  const hasCreationVerb = CREATION_VERBS_RE.test(trimmed)
  const roleBoost = isProductOrDesignRole(input.agentRole, input.agentName)

  for (const rule of INTENT_RULES) {
    if (rule.strongPatterns.some((pattern) => pattern.test(trimmed))) {
      // For 'docs' or 'sheets', require either a creation verb or product/design role to avoid matching pure reading questions
      if ((rule.type === 'docs' || rule.type === 'sheets') && !hasCreationVerb && !roleBoost) {
        continue
      }
      return {
        matched: true,
        explicitCommand: false,
        recommendedType: rule.type,
        typeLabel: typeLabelOf(rule.type),
        title: rule.title,
        reason: rule.reason,
        confidence: 'high',
        promptBody: trimmed,
        existingArtifacts: []
      }
    }
    if ((hasCreationVerb || roleBoost) && rule.mediumPatterns.some((pattern) => pattern.test(trimmed))) {
      return {
        matched: true,
        explicitCommand: false,
        recommendedType: rule.type,
        typeLabel: typeLabelOf(rule.type),
        title: rule.title,
        reason: rule.reason,
        confidence: 'medium',
        promptBody: trimmed,
        existingArtifacts: []
      }
    }
  }

  return null
}
