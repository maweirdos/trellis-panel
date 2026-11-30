import { z } from 'zod'
import type { IpcFail } from './ipc-errors'

export const OPEN_ARTIFACT_CORE_TYPE_IDS = ['docs', 'slides', 'whiteboard', 'design'] as const
export const OPEN_ARTIFACT_BUILTIN_TYPE_IDS = [
  'docs',
  'slides',
  'whiteboard',
  'design',
  'design-system',
  'sheets',
  'data',
  'motion',
  'page'
] as const

export type OpenArtifactBuiltinTypeId = (typeof OPEN_ARTIFACT_BUILTIN_TYPE_IDS)[number]

export interface OpenArtifactTypeMeta {
  readonly id: OpenArtifactBuiltinTypeId
  readonly label: string
  readonly shortLabel: string
  readonly description: string
  readonly core: boolean
}

export const OPEN_ARTIFACT_TYPE_CATALOG: readonly OpenArtifactTypeMeta[] = [
  { id: 'docs', label: '活文档', shortLabel: '文档', description: '多标签富文本文档、修订模式与 DOCX/PDF 导出', core: true },
  { id: 'slides', label: '演示文稿', shortLabel: 'PPT', description: '可翻页演示、演讲者备注与 PPTX/PDF 导出', core: true },
  { id: 'whiteboard', label: '协同白板', shortLabel: '白板', description: '无限画布、流程图、手绘草图与便签脑暴', core: true },
  { id: 'design', label: '网页与 UI 设计', shortLabel: '设计', description: '多画板交互原型、组件复用与高保真导出', core: true },
  { id: 'design-system', label: '设计系统', shortLabel: '规范', description: '品牌色板、排版令牌与组件标本库', core: false },
  { id: 'sheets', label: '电子表格', shortLabel: '表格', description: '公式引擎、多表计算与 XLSX/CSV 导出', core: false },
  { id: 'data', label: '数据看板', shortLabel: '看板', description: '交互式图表分析与本地数据可视化', core: false },
  { id: 'motion', label: '动态演示', shortLabel: '动效', description: '时间线动画与 MP4/GIF 导出', core: false },
  { id: 'page', label: '自由交互页', shortLabel: '交互页', description: '自定义 HTML/JS 交互式网页应用', core: false }
]

export const OPEN_ARTIFACT_TYPE_ALIASES: Readonly<Record<string, OpenArtifactBuiltinTypeId>> = {
  doc: 'docs',
  docs: 'docs',
  document: 'docs',
  文档: 'docs',
  slide: 'slides',
  slides: 'slides',
  ppt: 'slides',
  deck: 'slides',
  演示: 'slides',
  幻灯片: 'slides',
  board: 'whiteboard',
  whiteboard: 'whiteboard',
  白板: 'whiteboard',
  design: 'design',
  ui: 'design',
  web: 'design',
  prototype: 'design',
  原型: 'design',
  设计: 'design',
  'design-system': 'design-system',
  ds: 'design-system',
  sheet: 'sheets',
  sheets: 'sheets',
  表格: 'sheets',
  data: 'data',
  chart: 'data',
  dashboard: 'data',
  看板: 'data',
  motion: 'motion',
  video: 'motion',
  动效: 'motion',
  page: 'page',
  页面: 'page'
}

export interface ParsedArtifactsSlashCommand {
  readonly type?: OpenArtifactBuiltinTypeId
  readonly body: string
  readonly commandText: string
  readonly subcommandText?: string
  readonly start: number
  readonly end: number
  readonly commandStart: number
  readonly commandEnd: number
  readonly subcommandStart?: number
  readonly subcommandEnd?: number
}

const ARTIFACTS_SLASH_RE = /^(\s*)(\/artifacts)(?=$|\s)(?:([ \t]+)([^\s]+))?([\s\S]*)$/i

export function findOpenArtifactTypeMeta(typeId?: string): OpenArtifactTypeMeta | undefined {
  if (!typeId) return undefined
  return OPEN_ARTIFACT_TYPE_CATALOG.find((item) => item.id === typeId)
}

export function parseArtifactsSlashCommand(text: string): ParsedArtifactsSlashCommand | null {
  const match = ARTIFACTS_SLASH_RE.exec(text)
  if (!match) return null
  const leading = match[1] ?? ''
  const commandText = match[2] ?? '/artifacts'
  const gap = match[3] ?? ''
  const candidate = match[4]
  const tail = match[5] ?? ''
  const commandStart = leading.length
  const commandEnd = commandStart + commandText.length
  const normalizedCandidate = candidate?.trim().toLowerCase()
  const resolvedType = normalizedCandidate && Object.prototype.hasOwnProperty.call(OPEN_ARTIFACT_TYPE_ALIASES, normalizedCandidate)
    ? OPEN_ARTIFACT_TYPE_ALIASES[normalizedCandidate]
    : undefined
  if (candidate && resolvedType) {
    const subcommandStart = commandEnd + gap.length
    const subcommandEnd = subcommandStart + candidate.length
    return {
      type: resolvedType,
      body: tail.trim(),
      commandText,
      subcommandText: candidate,
      start: commandStart,
      end: subcommandEnd,
      commandStart,
      commandEnd,
      subcommandStart,
      subcommandEnd
    }
  }
  const rest = [candidate, tail].filter(Boolean).join('').trim()
  return {
    body: rest,
    commandText,
    start: commandStart,
    end: commandEnd,
    commandStart,
    commandEnd
  }
}

export const openArtifactTypeIdSchema = z.string().trim().min(1).max(64)

export const openArtifactCreateInputSchema = z.object({
  type: openArtifactTypeIdSchema,
  title: z.string().trim().min(1).max(160),
  cwd: z.string().trim().min(1).max(4096).optional(),
  threadId: z.string().trim().min(1).max(200).optional(),
  location: z.enum(['home', 'workspace']).optional()
}).strict()

export type OpenArtifactCreateInput = z.infer<typeof openArtifactCreateInputSchema>

export const openArtifactRenameInputSchema = z.object({
  urlOrId: z.string().trim().min(1).max(2048),
  title: z.string().trim().min(1).max(200)
}).strict()

export type OpenArtifactRenameInput = z.infer<typeof openArtifactRenameInputSchema>

export const openArtifactListInputSchema = z.object({
  type: openArtifactTypeIdSchema.optional(),
  query: z.string().trim().max(200).optional(),
  cwd: z.string().trim().max(4096).optional(),
  ensureDaemon: z.boolean().optional()
}).strict()

export type OpenArtifactListInput = z.infer<typeof openArtifactListInputSchema>

export const openArtifactIntentInputSchema = z.object({
  text: z.string().max(20_000),
  source: z.enum(['work', 'code', 'native', 'task']).optional(),
  agentRole: z.string().max(200).optional(),
  agentName: z.string().max(120).optional(),
  cwd: z.string().max(4096).optional(),
  threadId: z.string().max(200).optional()
}).strict()

export type OpenArtifactIntentInput = z.infer<typeof openArtifactIntentInputSchema>

export const openArtifactThreadEnableInputSchema = z.object({
  threadId: z.string().trim().min(1).max(200),
  cwd: z.string().trim().min(1).max(4096),
  preferredType: openArtifactTypeIdSchema.optional(),
  source: z.enum(['slash', 'intent-card', 'library']).optional()
}).strict()

export type OpenArtifactThreadEnableInput = z.infer<typeof openArtifactThreadEnableInputSchema>

export const openArtifactMcpGrantSchema = z.object({
  type: z.literal('http'),
  name: z.literal('open-artifact'),
  url: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+\/open-artifact\/mcp\/[a-f0-9]{32}$/),
  headers: z.array(z.object({
    name: z.literal('Authorization'),
    value: z.string().regex(/^Bearer [a-f0-9]{64}$/)
  }).strict()).length(1)
}).strict()

export type OpenArtifactMcpGrant = z.infer<typeof openArtifactMcpGrantSchema>

export interface OpenArtifactSummary {
  readonly id: string
  readonly url: string
  readonly title: string
  readonly type: string
  readonly typeTitle: string
  readonly root: string
  readonly project: string | null
  readonly viewUrl: string
  readonly pageUrl: string
  readonly thumbnail: string | null
  readonly updatedAt: string
  readonly createdAt: string
  readonly pinned: boolean
  readonly folderMissing?: boolean
  readonly ownerSessionId: string | null
  readonly ownerHarness: string | null
  readonly publicUrl: string | null
}

export interface OpenArtifactTypeInfo {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly runnable: boolean
  readonly enabled: boolean
  readonly version: string | null
  readonly scope: string
}

export interface OpenArtifactStatus {
  readonly state: 'idle' | 'starting' | 'connected' | 'disconnected' | 'stopped' | 'error'
  readonly running: boolean
  readonly daemonUrl: string | null
  readonly version: string | null
  readonly homeDir: string
  readonly cliPath: string | null
  readonly nodePath: string | null
  readonly nodeVersion: string | null
  readonly error: string | null
}

export interface OpenArtifactViewTarget {
  readonly id: string
  readonly url: string
  readonly title: string
  readonly type: string
  readonly viewUrl: string
  readonly embedUrl: string
  readonly sessionId: string | null
}

export interface OpenArtifactIntentSuggestion {
  readonly matched: boolean
  readonly explicitCommand: boolean
  readonly recommendedType: string
  readonly typeLabel: string
  readonly title: string
  readonly reason: string
  readonly confidence: 'high' | 'medium'
  readonly promptBody: string
  readonly existingArtifacts: readonly {
    readonly id: string
    readonly url: string
    readonly title: string
    readonly type: string
    readonly viewUrl: string | null
  }[]
}

export interface OpenArtifactThreadState {
  readonly threadId: string
  readonly enabled: boolean
  readonly preferredType?: string
  readonly enabledAt?: number
}

export interface OpenArtifactThumbnailInput {
  readonly urlOrId: string
  readonly force?: boolean
}

export interface OpenArtifactThumbnailResult {
  readonly thumbnail: string | null
  readonly stamp: string | null
  readonly empty?: boolean
  readonly pending?: boolean
}

export interface OpenArtifactThumbnailsBatchInput {
  readonly ids: readonly string[]
  readonly captureMissing?: boolean
}

export interface OpenArtifactThumbnailsBatchResult {
  readonly items: Readonly<Record<string, OpenArtifactThumbnailResult>>
}

export type OpenArtifactPushEvent =
  | { readonly kind: 'status'; readonly status: OpenArtifactStatus }
  | { readonly kind: 'open'; readonly target: OpenArtifactViewTarget }
  | { readonly kind: 'artifact'; readonly change: 'created' | 'updated' | 'removed'; readonly sessionId: string | null; readonly artifact: OpenArtifactViewTarget; readonly reloaded?: boolean }
  | { readonly kind: 'thumbnail'; readonly artifactId: string; readonly thumbnail: string | null; readonly stamp: string | null; readonly empty?: boolean }
  | {
      readonly kind: 'wake'
      readonly threadId: string
      readonly artifactId: string
      readonly artifactUrl: string
      readonly title: string
      readonly viewUrl: string
      readonly text: string
      readonly userText?: string
      readonly summary: string
      readonly from: 'owner' | 'collaborator' | 'system'
      readonly reason: 'comment' | 'request' | 'task'
      readonly requiresApproval: boolean
    }

export type OpenArtifactResult<T> = ({ readonly ok: true } & T) | IpcFail

export interface OpenArtifactApi {
  status(): Promise<OpenArtifactResult<{ readonly status: OpenArtifactStatus }>>
  ensureRunning(): Promise<OpenArtifactResult<{ readonly status: OpenArtifactStatus }>>
  stop(): Promise<OpenArtifactResult<{ readonly status: OpenArtifactStatus }>>
  list(input?: OpenArtifactListInput): Promise<OpenArtifactResult<{ readonly items: readonly OpenArtifactSummary[]; readonly status: OpenArtifactStatus }>>
  types(): Promise<OpenArtifactResult<{ readonly types: readonly OpenArtifactTypeInfo[] }>>
  create(input: OpenArtifactCreateInput): Promise<OpenArtifactResult<{ readonly artifact: OpenArtifactViewTarget }>>
  open(input: { readonly urlOrId: string; readonly threadId?: string }): Promise<OpenArtifactResult<{ readonly artifact: OpenArtifactViewTarget }>>
  rename(input: OpenArtifactRenameInput): Promise<OpenArtifactResult<{ readonly artifact: OpenArtifactSummary }>>
  remove(input: { readonly urlOrId: string }): Promise<OpenArtifactResult<{ readonly removed: true }>>
  thumbnail(input: OpenArtifactThumbnailInput): Promise<OpenArtifactResult<OpenArtifactThumbnailResult>>
  thumbnails(input: OpenArtifactThumbnailsBatchInput): Promise<OpenArtifactResult<OpenArtifactThumbnailsBatchResult>>
  detectIntent(input: OpenArtifactIntentInput): Promise<OpenArtifactResult<{ readonly suggestion: OpenArtifactIntentSuggestion | null }>>
  enableThread(input: OpenArtifactThreadEnableInput): Promise<OpenArtifactResult<{ readonly thread: OpenArtifactThreadState; readonly status: OpenArtifactStatus }>>
  threadState(input: { readonly threadId: string }): Promise<OpenArtifactResult<{ readonly thread: OpenArtifactThreadState }>>
  onEvent(listener: (event: OpenArtifactPushEvent) => void): () => void
}
