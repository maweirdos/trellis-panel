import { z } from 'zod'
import { openHostExternalUrl } from '@main/platform/host-env'
import { aiChat } from '@main/services/ai'
import { protectSecret, revealSecret } from '@main/services/integrations/credentials'
import { createDingTalkPersonalOAuthPort, createDingTalkWorkspace, createStableDingTalkStreamFactory, DingTalkRepository, type DingTalkBotGatewayPort, type DingTalkChatPort, type DingTalkStreamNetwork, type StableDingTalkClient } from '@main/services/integrations/dingtalk-workspace'
import { digest } from '@main/services/integrations/dingtalk-workspace/repository'
import { DingTalkRest } from '@main/services/integrations/dingtalk-workspace/rest'
import { createProxySocketAgent } from '@main/services/integrations/feishu-workspace/proxy-agent'
import { IntegrationError } from '@main/services/integrations/types'
import { proxyEnabled } from '@main/services/proxy'
import { getSettings } from '@main/services/store'
import type { WorkspaceGrant } from '@shared/daemon'
import type { AiConfig } from '@shared/types'
import type { DaemonContext } from './context'
import { createDingTalkExecution, type DingTalkRuntimePort } from './dingtalk-execution'
import type { DaemonWorkspaceScope } from './workspace-scope'

const nativeImport = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<unknown>

const DINGTALK_CHAT_SYSTEM_PROMPT = [
  '你是运行在本机 Crux 桌面端中的钉钉智能助手。',
  '请使用简洁、直接、有帮助的中文回答用户问题，避免冗长客套，适合在钉钉消息中快速阅读。',
  '你当前不能直接读写本地文件或执行命令；若用户需要创建项目任务或让 Agent 改代码，请提示使用 `/task create <内容>` 或 `/agent run <内容>`。'
].join('\n')

function resolveDingTalkAiConfig(cfg: AiConfig): AiConfig | null {
  if (cfg.providers?.length) {
    const candidates = cfg.providers
      .filter(provider => provider.enabled && provider.baseUrl.trim().length > 0)
      .flatMap(provider =>
        provider.models
          .filter(model => model.enabled)
          .map(model => ({ provider, model }))
      )
    const selected =
      candidates.find(item => item.provider.id === cfg.activeProviderId && item.model.id === cfg.model)
      ?? candidates.find(item => item.provider.id === cfg.activeProviderId)
      ?? candidates[0]
    if (!selected) return null
    return {
      ...cfg,
      enabled: true,
      baseUrl: selected.provider.baseUrl,
      apiKey: selected.provider.apiKey,
      apiKeyEncrypted: selected.provider.apiKeyEncrypted,
      apiFormat: selected.provider.apiFormat,
      activeProviderId: selected.provider.id,
      model: selected.model.id
    }
  }
  if (cfg.enabled && cfg.baseUrl.trim() && cfg.model.trim()) return cfg
  return null
}

function createDefaultDingTalkChatPort(assertOwner: () => void): DingTalkChatPort {
  return async ({ text, senderName, signal }) => {
    assertOwner()
    const resolved = resolveDingTalkAiConfig(getSettings().ai)
    if (!resolved) {
      throw new IntegrationError('本机尚未配置 AI 模型', 'denied')
    }
    const prompt = senderName ? `${senderName}：${text.slice(0, 8000)}` : text.slice(0, 8000)
    const result = await aiChat(
      resolved,
      [
        { role: 'system', content: DINGTALK_CHAT_SYSTEM_PROMPT },
        { role: 'user', content: prompt }
      ],
      { signal, maxTokens: 1500 }
    )
    if (!result.ok || !result.content?.trim()) {
      throw new IntegrationError(result.error || 'AI 未返回有效回复', 'upstream')
    }
    return result.content.trim().slice(0, 3800)
  }
}

export interface DingTalkCompositionInput {
  context: DaemonContext
  assertOwner(): void
  scope: Pick<DaemonWorkspaceScope, 'current' | 'capture' | 'assert'>
  currentGrant(workspaceId: string): WorkspaceGrant | null
  assertAdmission?(grant: WorkspaceGrant): void
  runtime: DingTalkRuntimePort
  /** Optional ws-compatible proxy adapter. Without it, configured proxies are
   * explicitly unavailable; Stream never silently opens a direct connection. */
  streamNetwork?: DingTalkStreamNetwork
  botGateway?: DingTalkBotGatewayPort
  chat?: DingTalkChatPort
  openBrowser?(url: string): Promise<void>
  changed?(): void
}

export function createDingTalkComposition(input: DingTalkCompositionInput) {
  const { context, scope } = input
  const assertGrant = (grant: WorkspaceGrant): void => {
    input.assertOwner(); scope.assert(grant)
    input.assertAdmission?.(grant)
    const current = input.currentGrant(grant.workspaceId)
    if (!current || current.grantId !== grant.grantId || current.revision !== grant.revision || current.root !== grant.root) throw new IntegrationError('原钉钉工作区授权已变更或撤销', 'denied')
  }
  const repository = new DingTalkRepository(context.directory, { protect: protectSecret, reveal: revealSecret }, input.assertOwner)
  const execution = createDingTalkExecution(input.runtime, assertGrant)
  const rest = new DingTalkRest(undefined, app => {
    input.assertOwner()
    const saved = repository.read().apps.find(item => item.id === app.id && item.revision === app.revision)
    if (!saved?.secret || saved.state === 'revoked') throw new IntegrationError('原应用已变更或撤销', 'denied')
  })
  const stream = createStableDingTalkStreamFactory({
    version: '2.1.5', rest,
    async load() {
      input.assertOwner()
      // The official package uses v2.1.5 internally and exports .mjs/.cjs. Use
      // its export map, not the stale package.main path ending in index.js.
      const manifest = z.object({ version: z.string(), license: z.literal('MIT') }).parse(require('dingtalk-stream/package.json'))
      if (manifest.version.replace(/^v/, '') !== '2.1.5') throw new IntegrationError('必须安装官方 dingtalk-stream 2.1.5；当前版本不匹配', 'conflict')
      const module = z.object({ DWClient: z.custom<new (config: { clientId: string; clientSecret: string; keepAlive: boolean; debug: boolean }) => StableDingTalkClient>(value => typeof value === 'function') }).parse(await nativeImport('dingtalk-stream'))
      return { DWClient: module.DWClient }
    },
    network: input.streamNetwork ?? {
      async socketOptions() {
        if (!proxyEnabled()) return { mode: 'direct' as const }
        const agent = await createProxySocketAgent(getSettings().proxy)
        if (!agent) throw new IntegrationError('当前已启用代理，但未能初始化 Stream 代理通道；已阻止直连', 'denied')
        return { mode: 'proxy' as const, agent }
      }
    }
  })
  const personal = createDingTalkPersonalOAuthPort({
    resolveApp: (appId, appRevision) => {
      input.assertOwner()
      return repository.read().apps.find(item => item.id === appId && item.revision === appRevision)
    },
    rest
  })
  const workspace = createDingTalkWorkspace({
    repository,
    stream,
    execution,
    personal,
    openBrowser: input.openBrowser ?? openHostExternalUrl,
    chat: input.chat ?? createDefaultDingTalkChatPort(input.assertOwner),
    changed: input.changed,
    botGateway: input.botGateway,
    networkKey: () => digest(getSettings().proxy),
    workspace: {
      current(expectedRoot) {
        input.assertOwner()
        const grant = expectedRoot === null ? null : scope.capture(expectedRoot)
        if (expectedRoot === null && scope.current()) throw new IntegrationError('当前请求包含工作区授权，必须携带对应 expectedRoot', 'conflict')
        return { nativeSubject: context.identity.userId, workspace: grant }
      },
      assertWorkspace: assertGrant
    }
  })
  let started = false
  return {
    ...workspace,
    execution,
    repository,
    async poll() { if (!started && repository.hasBackgroundWork()) { await workspace.start(); started = true } },
    async shutdown() { await workspace.shutdown(); execution.close() }
  }
}
