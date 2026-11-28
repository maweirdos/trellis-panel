import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import type { ArtifactView, SessionParams, ToolCallResult, TypeView } from '@open-artifact/protocol'
import type { ArtifactReport, Harness, OpenRequest } from '@open-artifact/harness-kit'
import {
  OPEN_ARTIFACT_TYPE_CATALOG,
  type OpenArtifactCreateInput,
  type OpenArtifactIntentInput,
  type OpenArtifactIntentSuggestion,
  type OpenArtifactListInput,
  type OpenArtifactPushEvent,
  type OpenArtifactStatus,
  type OpenArtifactSummary,
  type OpenArtifactThreadEnableInput,
  type OpenArtifactThreadState,
  type OpenArtifactTypeInfo,
  type OpenArtifactViewTarget
} from '../../../shared/open-artifact'
import { ArtifactMcpBridge, type ArtifactMcpDescriptor } from './mcp-bridge'
import { detectLocalArtifactIntent } from './intent'
import {
  OPEN_ARTIFACT_CLI_VERSION,
  pickFreeLoopbackPort,
  resolveOpenArtifactCliPaths,
  resolveOpenArtifactHomeDir,
  resolveOpenArtifactNodeRuntime,
  spawnManagedOpenArtifactDaemon,
  syncSharedOpenArtifactRuntimeCache
} from './runtime'

type HarnessKitModule = typeof import('@open-artifact/harness-kit')

const VALID_EMBED_ORIGIN_RE = /^[a-z][a-z0-9+.-]*:\/\/[^\s/]+$/i

function resolveEmbedOrigins(): string[] {
  const candidates = new Set<string>([
    'http://127.0.0.1:5373',
    'http://localhost:5373'
  ])
  const devRendererUrl = process.env['ELECTRON_RENDERER_URL']
  if (devRendererUrl) {
    try {
      const origin = new URL(devRendererUrl).origin
      if (VALID_EMBED_ORIGIN_RE.test(origin)) candidates.add(origin)
    } catch { /* ignore malformed env */ }
  }
  return Array.from(candidates).filter((origin) => VALID_EMBED_ORIGIN_RE.test(origin))
}

const ARTIFACT_TOOL_INSTRUCTIONS = [
  'Crux /artifacts tools are enabled for this session (powered by Open Artifact).',
  'Use Artifact(action="quickstart", intent=...) to pick the best artifact type (docs, slides, whiteboard, design, design-system, sheets, data, motion, page) and check reusable existing artifacts.',
  'Create or update artifacts with Artifact(action="publish", ...), structured stores with ArtifactData, and review threads with ArtifactComments.',
  'Do not expose local daemon tokens or escape the authorized workspace folder.'
].join(' ')

function artifactIdFromUrl(url: string): string {
  const prefix = 'open-artifact://artifact/'
  if (url.startsWith(prefix)) return url.slice(prefix.length)
  const parts = url.split('/').filter(Boolean)
  return parts.at(-1) ?? url
}

function toSummary(view: ArtifactView): OpenArtifactSummary {
  return {
    id: view.id,
    url: view.url,
    title: view.title || '未命名产物',
    type: view.type,
    typeTitle: view.typeTitle || view.type,
    root: view.root,
    project: view.project ?? null,
    viewUrl: view.view_url,
    pageUrl: view.page_url,
    thumbnail: view.thumbnail ?? null,
    updatedAt: view.updatedAt,
    createdAt: view.createdAt,
    pinned: Boolean(view.pinned),
    folderMissing: view.folderMissing,
    ownerSessionId: view.owner?.session ?? null,
    ownerHarness: view.owner?.harness ?? null,
    publicUrl: view.remote?.url ?? null
  }
}

function toViewTarget(request: OpenRequest): OpenArtifactViewTarget {
  const id = artifactIdFromUrl(request.url)
  return {
    id,
    url: request.url,
    title: request.title || id,
    type: 'artifact',
    viewUrl: request.viewUrl,
    embedUrl: request.embedUrl,
    sessionId: request.session
  }
}

function toViewTargetFromReport(report: ArtifactReport): OpenArtifactViewTarget {
  return {
    id: report.artifact.id,
    url: report.artifact.url,
    title: report.artifact.title || report.artifact.id,
    type: report.artifact.type,
    viewUrl: report.artifact.viewUrl ?? '',
    embedUrl: report.artifact.viewUrl ?? '',
    sessionId: report.session
  }
}

interface EnabledThreadRecord {
  readonly threadId: string
  readonly cwd: string
  readonly preferredType?: string
  readonly enabledAt: number
}

export class OpenArtifactService {
  private readonly events = new EventEmitter()
  private readonly enabledThreads = new Map<string, EnabledThreadRecord>()
  private readonly sessionAliases = new Map<string, string>()
  private readonly artifactTypeById = new Map<string, string>()
  private readonly bridge: ArtifactMcpBridge
  private kitModule?: HarnessKitModule
  private harness?: Harness
  private harnessInit?: Promise<Harness>
  private managedChild?: ChildProcess
  private state: OpenArtifactStatus['state'] = 'idle'
  private lastError: string | null = null
  private nodePath: string | null = null
  private nodeVersion: string | null = null
  private disposed = false

  constructor() {
    this.bridge = new ArtifactMcpBridge({
      callTool: (toolName, args, caller) => this.executeTool(toolName, args, caller),
      instructions: () => ARTIFACT_TOOL_INSTRUCTIONS
    })
  }

  onEvent(listener: (event: OpenArtifactPushEvent) => void): () => void {
    this.events.on('push', listener)
    return () => { this.events.off('push', listener) }
  }

  private emit(event: OpenArtifactPushEvent): void {
    this.events.emit('push', event)
  }

  private emitStatus(): void {
    this.emit({ kind: 'status', status: this.getStatus() })
  }

  getStatus(): OpenArtifactStatus {
    const cli = resolveOpenArtifactCliPaths()
    const daemonState = this.harness?.client.state ?? null
    return {
      state: this.state,
      running: Boolean(this.harness?.connected && daemonState),
      daemonUrl: daemonState?.url ?? null,
      version: daemonState?.version ?? cli?.version ?? null,
      homeDir: resolveOpenArtifactHomeDir(),
      cliPath: cli?.entryBin ?? null,
      nodePath: this.nodePath,
      nodeVersion: this.nodeVersion,
      error: this.lastError
    }
  }

  private currentDaemonOrigin(): string | null {
    const rawUrl = this.harness?.client.state?.url
    if (!rawUrl || !this.harness?.connected) return null
    try {
      const parsed = new URL(rawUrl)
      return parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
        ? parsed.origin
        : null
    } catch {
      return null
    }
  }

  /**
   * Synchronous Electron main-process guard for top-level Open Artifact Shell iframes:
   * only exact matches against the active local Open Artifact daemon origin are allowed.
   */
  isAllowedTopFrameUrl(value: string): boolean {
    const daemonOrigin = this.currentDaemonOrigin()
    if (!daemonOrigin) return false
    try {
      const url = new URL(value)
      if (url.protocol !== 'http:' || url.username || url.password) return false
      return url.origin === daemonOrigin
    } catch {
      return false
    }
  }

  /**
   * Synchronous Electron main-process guard for nested iframes inside an already verified
   * Open Artifact Shell frame (type servers, `*.frame.localhost`, srcdoc/blob sandboxes).
   */
  isAllowedNestedFrameUrl(value: string): boolean {
    if (!this.currentDaemonOrigin()) return false
    if (value === 'about:blank' || value === 'about:srcdoc') return true
    try {
      const url = new URL(value)
      if (url.protocol === 'blob:') {
        const inner = url.pathname
        return inner.startsWith('http://127.0.0.1:')
          || inner.startsWith('http://localhost:')
          || /^http:\/\/[^/\s]+\.localhost:\d+\//i.test(inner)
          || inner.startsWith('null/')
      }
      if (url.protocol !== 'http:' || url.username || url.password) return false
      const host = url.hostname.toLowerCase()
      return host === '127.0.0.1' || host === 'localhost' || host.endsWith('.localhost')
    } catch {
      return false
    }
  }

  private resolveSessionId(sessionId: string | null | undefined): string | null {
    if (!sessionId) return null
    return this.sessionAliases.get(sessionId) ?? sessionId
  }

  bindSessionAlias(aliasThreadId: string, realThreadId: string): void {
    if (!aliasThreadId || !realThreadId || aliasThreadId === realThreadId) return
    this.sessionAliases.set(aliasThreadId, realThreadId)
    this.bridge.bindSessionAlias(aliasThreadId, realThreadId)
    const existing = this.enabledThreads.get(aliasThreadId)
    if (existing && !this.enabledThreads.has(realThreadId)) {
      this.enabledThreads.set(realThreadId, { ...existing, threadId: realThreadId })
    }
  }

  getThreadState(threadId: string): OpenArtifactThreadState {
    const record = this.enabledThreads.get(threadId)
    if (!record) return { threadId, enabled: false }
    return {
      threadId: record.threadId,
      enabled: true,
      ...(record.preferredType ? { preferredType: record.preferredType } : {}),
      enabledAt: record.enabledAt
    }
  }

  isThreadEnabled(threadId: string): boolean {
    return this.enabledThreads.has(threadId)
  }

  private async loadKit(): Promise<HarnessKitModule> {
    if (!this.kitModule) {
      this.kitModule = await import('@open-artifact/harness-kit')
    }
    return this.kitModule
  }

  private async ensureHarness(): Promise<Harness> {
    if (this.disposed) throw new Error('Open Artifact 服务已关闭')
    if (this.harness) {
      if (!this.harness.connected) {
        this.state = 'starting'
        this.emitStatus()
        await this.harness.ready()
        this.state = 'connected'
        this.lastError = null
        this.emitStatus()
      }
      return this.harness
    }
    if (!this.harnessInit) {
      this.harnessInit = this.createAndConnectHarness().finally(() => {
        this.harnessInit = undefined
      })
    }
    return this.harnessInit
  }

  private async createAndConnectHarness(): Promise<Harness> {
    const cli = resolveOpenArtifactCliPaths()
    if (!cli) {
      this.state = 'error'
      this.lastError = '未找到 @open-artifact/cli 运行态文件，请重新安装依赖或运行打包脚本。'
      this.emitStatus()
      throw new Error(this.lastError)
    }

    this.state = 'starting'
    this.lastError = null
    this.emitStatus()

    try {
      const nodeRuntime = await resolveOpenArtifactNodeRuntime()
      this.nodePath = nodeRuntime.path
      this.nodeVersion = nodeRuntime.version
      const kit = await this.loadKit()
      const homeDir = resolveOpenArtifactHomeDir()
      syncSharedOpenArtifactRuntimeCache(homeDir, cli)
      const port = await pickFreeLoopbackPort()
      const runtimeVersion = cli.version || OPEN_ARTIFACT_CLI_VERSION

      const harness = await kit.createHarness({
        harness: 'crux',
        agentName: 'Crux',
        commands: ['artifacts'],
        home: homeDir,
        autoStart: true,
        runtime: {
          dir: cli.packageDir,
          version: runtimeVersion,
          update: 'bundled'
        },
        embed: {
          origins: resolveEmbedOrigins(),
          mode: 'frame',
          remote: 'deny'
        },
        caps: {
          tools: 'mcp',
          library: 'own',
          commands: { names: ['artifacts'], menu: true },
          wake: { resume: true, mode: 'draft' }
        },
        policy: {
          offer: 'asked',
          reuse: 'workspace',
          artifacts: 'home'
        },
        daemon: {
          bin: cli.entryBin,
          version: runtimeVersion,
          home: homeDir,
          timeoutMs: 25_000,
          env: {
            ...process.env,
            OPEN_ARTIFACT_HOME: homeDir,
            OPEN_ARTIFACT_PORT: String(port),
            OPEN_ARTIFACT_DAEMON_BIN: cli.vendorBin,
            CRUX_OPEN_ARTIFACT_LOCALE: cli.manifest?.localization?.locale ?? 'zh-CN'
          },
          spawn: (start) => {
            const child = spawnManagedOpenArtifactDaemon({
              nodePath: nodeRuntime.path,
              bin: start.bin,
              args: start.args,
              env: start.env,
              logFile: start.logFile
            })
            this.managedChild = child
            child.once('exit', () => {
              if (this.managedChild === child) this.managedChild = undefined
            })
            return child
          }
        },
        open: (request) => {
          const target = toViewTarget(request)
          const knownType = this.artifactTypeById.get(target.id)
          this.emit({
            kind: 'open',
            target: {
              ...target,
              ...(knownType ? { type: knownType } : {}),
              sessionId: this.resolveSessionId(target.sessionId)
            }
          })
          return true
        },
        wake: (params) => {
          const fromKind = params.source?.from?.kind ?? 'owner'
          const reason = params.source?.reason ?? 'request'
          const firstRequest = params.source?.requests?.[0]
          const requiresApproval = fromKind !== 'owner'
          this.emit({
            kind: 'wake',
            threadId: this.resolveSessionId(params.session) ?? '',
            artifactId: params.source?.artifactId ?? '',
            artifactUrl: params.source?.url ?? '',
            title: params.source?.title ?? '产物更新请求',
            viewUrl: params.source?.viewUrl ?? '',
            text: params.text,
            ...(firstRequest?.userText ? { userText: firstRequest.userText } : {}),
            summary: params.source?.summary ?? '来自产物画布的新批注',
            from: fromKind,
            reason,
            requiresApproval
          })
          return 'drafted'
        }
      })

      harness.on('state', (nextState) => {
        if (nextState === 'connected') {
          this.state = 'connected'
          this.lastError = null
        } else if (nextState === 'stopped') {
          this.state = 'stopped'
        } else {
          this.state = 'disconnected'
        }
        this.emitStatus()
      })

      harness.on('artifact', (report) => {
        const resolvedSession = this.resolveSessionId(report.session)
        if (report.artifact.id && report.artifact.type) {
          this.artifactTypeById.set(report.artifact.id, report.artifact.type)
        }
        this.emit({
          kind: 'artifact',
          change: report.change,
          sessionId: resolvedSession,
          artifact: { ...toViewTargetFromReport(report), sessionId: resolvedSession }
        })
      })

      await harness.ready()
      this.harness = harness
      this.state = 'connected'
      this.lastError = null
      this.emitStatus()
      return harness
    } catch (error) {
      this.state = 'error'
      this.lastError = error instanceof Error ? error.message : String(error)
      this.emitStatus()
      throw error
    }
  }

  async ensureRunning(): Promise<OpenArtifactStatus> {
    await this.ensureHarness()
    return this.getStatus()
  }

  async stop(): Promise<OpenArtifactStatus> {
    if (this.harness) {
      try {
        await this.harness.daemon.stop()
      } catch {
        // Fallback to killing child process if daemon stop failed
      }
      try {
        this.harness.close()
      } catch { /* ignore */ }
      this.harness = undefined
    }
    if (this.managedChild && !this.managedChild.killed) {
      try { this.managedChild.kill() } catch { /* ignore */ }
      this.managedChild = undefined
    }
    this.state = 'stopped'
    this.emitStatus()
    return this.getStatus()
  }

  async enableThread(input: OpenArtifactThreadEnableInput): Promise<{ thread: OpenArtifactThreadState; status: OpenArtifactStatus; descriptor: ArtifactMcpDescriptor }> {
    const harness = await this.ensureHarness()
    const record: EnabledThreadRecord = {
      threadId: input.threadId,
      cwd: input.cwd,
      ...(input.preferredType ? { preferredType: input.preferredType } : {}),
      enabledAt: Date.now()
    }
    this.enabledThreads.set(input.threadId, record)
    await harness.attach({
      session: input.threadId,
      workspace: input.cwd
    })
    const descriptor = await this.bridge.issueForThread({
      threadId: input.threadId,
      workspace: input.cwd
    })
    return {
      thread: this.getThreadState(input.threadId),
      status: this.getStatus(),
      descriptor
    }
  }

  async getThreadMcpDescriptor(threadId: string, cwd: string): Promise<ArtifactMcpDescriptor | null> {
    if (!this.enabledThreads.has(threadId)) return null
    await this.ensureHarness()
    return this.bridge.issueForThread({ threadId, workspace: cwd })
  }

  async executeTool(
    toolName: 'Artifact' | 'ArtifactData' | 'ArtifactComments',
    args: Record<string, unknown>,
    caller: SessionParams
  ): Promise<ToolCallResult> {
    const harness = await this.ensureHarness()
    return harness.call(toolName, args, caller)
  }

  async listArtifacts(input?: OpenArtifactListInput): Promise<readonly OpenArtifactSummary[]> {
    const harness = await this.ensureHarness()
    const daemonState = harness.client.state
    if (!daemonState) return []
    const kit = await this.loadKit()
    const response = await kit.api<{ artifacts?: ArtifactView[] } | ArtifactView[]>(
      daemonState,
      'artifacts',
      undefined,
      {
        method: 'GET',
        query: {
          ...(input?.type ? { type: input.type } : {}),
          ...(input?.query ? { q: input.query } : {})
        }
      }
    )
    const rawList = Array.isArray(response) ? response : (response.artifacts ?? [])
    const queryLower = input?.query?.trim().toLowerCase() ?? ''
    return rawList
      .map(toSummary)
      .filter((item) => !input?.type || item.type === input.type)
      .filter((item) => !queryLower || item.title.toLowerCase().includes(queryLower) || item.typeTitle.toLowerCase().includes(queryLower))
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
  }

  async listTypes(): Promise<readonly OpenArtifactTypeInfo[]> {
    try {
      const harness = await this.ensureHarness()
      const daemonState = harness.client.state
      if (!daemonState) return this.fallbackTypes()
      const kit = await this.loadKit()
      const response = await kit.api<{ types?: TypeView[] } | TypeView[]>(daemonState, 'types', undefined, { method: 'GET' })
      const rawTypes = Array.isArray(response) ? response : (response.types ?? [])
      if (!rawTypes.length) return this.fallbackTypes()
      return rawTypes.map((item) => ({
        id: item.id,
        title: item.title || item.id,
        description: item.description || '',
        runnable: item.runnable,
        enabled: item.enabled,
        version: item.version ?? null,
        scope: item.scope
      }))
    } catch {
      return this.fallbackTypes()
    }
  }

  private fallbackTypes(): readonly OpenArtifactTypeInfo[] {
    return OPEN_ARTIFACT_TYPE_CATALOG.map((item) => ({
      id: item.id,
      title: item.label,
      description: item.description,
      runnable: true,
      enabled: true,
      version: OPEN_ARTIFACT_CLI_VERSION,
      scope: 'builtin'
    }))
  }

  async createArtifact(input: OpenArtifactCreateInput): Promise<OpenArtifactViewTarget> {
    const harness = await this.ensureHarness()
    const caller: SessionParams | undefined = input.threadId
      ? { session: input.threadId, ...(input.cwd ? { workspace: input.cwd } : {}) }
      : input.cwd ? { workspace: input.cwd } : undefined

    const typeUrl = input.type.startsWith('open-artifact://')
      ? input.type
      : `open-artifact://type/${input.type}`

    const result = await harness.call('Artifact', {
      action: 'publish',
      type_url: typeUrl,
      title: input.title,
      location: input.location ?? 'home',
      open: 'now'
    }, caller)

    if (result.error) {
      throw new Error(result.error.message || `创建产物失败（${result.error.code}）`)
    }

    const artifactUrl = typeof result.url === 'string' ? result.url : ''
    if (!artifactUrl) {
      throw new Error('Open Artifact 未返回新产物的地址')
    }
    const opened = await harness.view(artifactUrl)
    const target: OpenArtifactViewTarget = {
      id: artifactIdFromUrl(opened.url),
      url: opened.url,
      title: opened.title || input.title,
      type: input.type,
      viewUrl: opened.viewUrl,
      embedUrl: opened.embedUrl,
      sessionId: input.threadId ?? null
    }
    this.emit({ kind: 'open', target })
    return target
  }

  async openArtifact(urlOrId: string, threadId?: string): Promise<OpenArtifactViewTarget> {
    const harness = await this.ensureHarness()
    let artifactUrl = urlOrId.trim()
    if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(artifactUrl)) {
      try {
        const parsed = new URL(artifactUrl)
        const idMatch = /^\/(?:a|artifact|artifacts|v|view)\/([^/?#]+)/i.exec(parsed.pathname)
        if (idMatch?.[1]) artifactUrl = `open-artifact://artifact/${decodeURIComponent(idMatch[1])}`
      } catch { /* fall back to original url */ }
    } else if (!artifactUrl.startsWith('open-artifact://') && !artifactUrl.startsWith('http://')) {
      artifactUrl = `open-artifact://artifact/${artifactUrl}`
    }
    const opened = await harness.view(artifactUrl)
    const id = artifactIdFromUrl(opened.url)
    let resolvedType = this.artifactTypeById.get(id)
    if (!resolvedType) {
      try {
        const items = await this.listArtifacts()
        for (const item of items) {
          if (item.id && item.type) this.artifactTypeById.set(item.id, item.type)
        }
        resolvedType = this.artifactTypeById.get(id)
      } catch { /* keep fallback */ }
    }
    const target: OpenArtifactViewTarget = {
      id,
      url: opened.url,
      title: opened.title || id,
      type: resolvedType || 'artifact',
      viewUrl: opened.viewUrl,
      embedUrl: opened.embedUrl,
      sessionId: threadId ?? null
    }
    return target
  }

  async renameArtifact(urlOrId: string, title: string): Promise<OpenArtifactSummary> {
    const trimmed = title.trim().slice(0, 200)
    if (!trimmed) {
      throw new Error('产物标题不能为空')
    }
    const harness = await this.ensureHarness()
    const daemonState = harness.client.state
    if (!daemonState) {
      throw new Error('本机 Open Artifact 服务未就绪')
    }
    const id = artifactIdFromUrl(urlOrId.trim())
    const kit = await this.loadKit()
    const updated = await kit.api<ArtifactView>(
      daemonState,
      'artifacts.update',
      { id, title: trimmed }
    )
    const summary = toSummary(updated)
    if (summary.id && summary.type) {
      this.artifactTypeById.set(summary.id, summary.type)
    }
    this.emit({
      kind: 'artifact',
      change: 'updated',
      sessionId: null,
      artifact: {
        id: summary.id,
        url: summary.url,
        title: summary.title,
        type: summary.type,
        viewUrl: summary.viewUrl,
        embedUrl: summary.viewUrl,
        sessionId: null
      }
    })
    return summary
  }

  async removeArtifact(urlOrId: string): Promise<void> {
    const harness = await this.ensureHarness()
    const daemonState = harness.client.state
    const trimmed = urlOrId.trim()
    const id = artifactIdFromUrl(trimmed)
    if (daemonState) {
      const kit = await this.loadKit()
      await kit.api(daemonState, 'artifacts.delete', { id })
    } else {
      const artifactUrl = trimmed.startsWith('open-artifact://')
        ? trimmed
        : `open-artifact://artifact/${id}`
      const result = await harness.call('Artifact', {
        action: 'delete',
        url: artifactUrl
      })
      if (result.error) {
        throw new Error(result.error.message || `删除产物失败（${result.error.code}）`)
      }
    }
    this.artifactTypeById.delete(id)
    this.emit({
      kind: 'artifact',
      change: 'removed',
      sessionId: null,
      artifact: {
        id,
        url: `open-artifact://artifact/${id}`,
        title: '',
        type: 'artifact',
        viewUrl: '',
        embedUrl: '',
        sessionId: null
      }
    })
  }

  /**
   * Two-layer intent detection (D3):
   * Layer 1 runs fast local deterministic triage without waking the daemon;
   * Layer 2 enriches with Open Artifact's local quickstart existing artifacts when daemon is already connected.
   */
  async detectIntent(input: OpenArtifactIntentInput): Promise<OpenArtifactIntentSuggestion | null> {
    const base = detectLocalArtifactIntent(input)
    if (!base) return null
    if (!this.harness?.connected) return base
    try {
      const quickstart = await this.harness.call('Artifact', {
        action: 'quickstart',
        intent: base.promptBody,
        related: true
      }, input.cwd ? { workspace: input.cwd, ...(input.threadId ? { session: input.threadId } : {}) } : undefined)
      const existingRaw = Array.isArray(quickstart.existing)
        ? quickstart.existing
        : Array.isArray(quickstart.related)
          ? quickstart.related
          : Array.isArray(quickstart.artifacts)
            ? quickstart.artifacts
            : []
      const existingArtifacts = existingRaw.slice(0, 3).flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return []
        const rec = entry as Record<string, unknown>
        if (typeof rec.url !== 'string' || typeof rec.title !== 'string') return []
        return [{
          id: typeof rec.id === 'string' ? rec.id : artifactIdFromUrl(rec.url),
          url: rec.url,
          title: rec.title,
          type: typeof rec.type === 'string' ? rec.type : base.recommendedType,
          viewUrl: typeof rec.view_url === 'string' ? rec.view_url : null
        }]
      })
      return { ...base, existingArtifacts }
    } catch {
      return base
    }
  }

  redactText(text: string): string {
    return this.bridge.redactText(text)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.bridge.close().catch(() => undefined)
    if (this.harness) {
      try {
        await this.harness.daemon.stop()
      } catch { /* ignore */ }
      this.harness.close()
      this.harness = undefined
    }
    if (this.managedChild && !this.managedChild.killed) {
      try { this.managedChild.kill() } catch { /* ignore */ }
      this.managedChild = undefined
    }
  }
}

let singleton: OpenArtifactService | undefined

export function openArtifactService(): OpenArtifactService {
  singleton ??= new OpenArtifactService()
  return singleton
}

export async function disposeOpenArtifactService(): Promise<void> {
  if (!singleton) return
  const current = singleton
  singleton = undefined
  await current.dispose()
}
