import { Check, ChevronDown, Download, Loader2, Plus, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { ToolBrandIcon } from '@/components/ToolBrandIcon'
import { toCruxRuntimeKind, useLocalExecutionSlot } from '@/crux/local-execution-slot'
import { Button, CopyMorphIcon, DisclosureGrid, useRetainedValue } from '@/my/ui'
import { useApp } from '@/store'
import { ACP_PRESETS, BUILTINS, NATIVES } from '@shared/acp-runtime-catalog'
import type { AcpAgentStatus, AiApiFormat, ModelFetchResult, ModelProvider } from '@shared/types'
import { OnboardingProviderGlyph } from './OnboardingStage'

export interface PiProviderPreset {
  id: string
  label: string
  name: string
  baseUrl: string
  apiFormat: AiApiFormat
  defaultModel: string
  local: boolean
}

export const PI_PROVIDER_PRESETS: readonly PiProviderPreset[] = [
  { id: 'deepseek', label: 'DeepSeek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', apiFormat: 'openai', defaultModel: 'deepseek-chat', local: false },
  { id: 'zhipu', label: '智谱 GLM', name: '智谱 (BigModel)', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiFormat: 'openai', defaultModel: 'glm-4.7', local: false },
  { id: 'kimi', label: 'Kimi', name: 'Kimi (Moonshot)', baseUrl: 'https://api.moonshot.cn/v1', apiFormat: 'openai', defaultModel: 'kimi-k2', local: false },
  { id: 'openai', label: 'OpenAI', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', apiFormat: 'openai', defaultModel: 'gpt-4o', local: false },
  { id: 'ollama', label: 'Ollama', name: 'Ollama (本地)', baseUrl: 'http://localhost:11434', apiFormat: 'ollama', defaultModel: '', local: true }
]

export function isReadyExternalAgent(agent: AcpAgentStatus): boolean {
  return agent.enabled && agent.launchKind !== 'custom' && agent.id !== 'pi' && agent.available && !agent.setupRequired
}

export function isAdapterPendingExternalAgent(agent: AcpAgentStatus): boolean {
  return agent.enabled && agent.launchKind !== 'custom' && agent.id !== 'pi' && !agent.available && Boolean(agent.setupRequired && agent.cliUpdate?.executablePath)
}

function sourceTagFor(agent: AcpAgentStatus): string {
  const id = agent.runtimeId ?? agent.id
  if (agent.cliUpdate?.currentVersion) return `本机 CLI · v${agent.cliUpdate.currentVersion}`
  if (agent.adapterVersion && agent.launchKind === 'native') return `本机 CLI · v${agent.adapterVersion}`
  if (agent.openCodeServerConfigured) return '本机 HTTP 服务'
  if (id === 'claude' || id === 'codex') return '本机 CLI · npm'
  if (id === 'antigravity' || id === 'dsh' || id === 'pi-acp') return '本机 CLI · ACP'
  if (id === 'opencode') return '本机 CLI · HTTP'
  if (agent.launchKind === 'bundled') return '内置桥接'
  if (agent.launchKind === 'local') return '本地 ACP'
  return '本机 CLI'
}

function installHintFor(agent: AcpAgentStatus): string {
  const id = agent.runtimeId ?? agent.id
  if (id in NATIVES) return NATIVES[id as keyof typeof NATIVES].installHint
  if (id in ACP_PRESETS && 'installHint' in ACP_PRESETS[id as keyof typeof ACP_PRESETS]) {
    return (ACP_PRESETS[id as keyof typeof ACP_PRESETS] as { installHint: string }).installHint
  }
  if (id in BUILTINS) return `安装 ${BUILTINS[id as keyof typeof BUILTINS].name} 适配器`
  return '可在设置中配置'
}

function canInstallRuntime(agent: AcpAgentStatus): boolean {
  const id = agent.runtimeId ?? agent.id
  if (id === 'antigravity') return false
  const native = agent.launchKind === 'native' && !agent.openCodeServerConfigured
  const managed = agent.launchKind === 'managed' && (id === 'codex' || id === 'claude')
  return (native || managed) && (Boolean(agent.setupRequired) || (native && !agent.available)) && !agent.setupBlockedReason && agent.updateStatus !== 'ahead'
}

export interface AgentDiscoveryStepProps {
  agents: AcpAgentStatus[] | null
  loading: boolean
  loadError: string | null
  selectedAgentId: string
  selectedPiProviderId: string
  onAgentsChange: (next: AcpAgentStatus[]) => void
  onRefresh: () => Promise<void>
  onSelectAgent: (id: string) => void
  onHoverAgent: (id: string | null) => void
  onSelectPiProvider: (providerId: string) => void
  onBusyChange?: (busy: boolean) => void
}

export function AgentDiscoveryStep({
  agents,
  loading,
  loadError,
  selectedAgentId,
  selectedPiProviderId,
  onAgentsChange,
  onRefresh,
  onSelectAgent,
  onHoverAgent,
  onSelectPiProvider,
  onBusyChange
}: AgentDiscoveryStepProps): JSX.Element {
  const settings = useApp((s) => s.settings)
  const saveSettings = useApp((s) => s.saveSettings)

  const [moreOpen, setMoreOpen] = useState(false)
  const [inlinePiOpen, setInlinePiOpen] = useState(false)
  const [piKey, setPiKey] = useState('')
  const [piSaving, setPiSaving] = useState(false)
  const [piNotice, setPiNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const visiblePiNotice = useRetainedValue(piNotice)
  const [pendingAction, setPendingAction] = useState<string | null>(null)
  const [rowNotice, setRowNotice] = useState<{ id: string; ok: boolean; text: string } | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const mounted = useRef(true)
  const copyTimer = useRef<number | null>(null)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
      onHoverAgent(null)
      onBusyChange?.(false)
    }
  }, [onBusyChange, onHoverAgent])

  useEffect(() => {
    onBusyChange?.(piSaving || pendingAction !== null)
  }, [piSaving, pendingAction, onBusyChange])

  const externalAgents = (agents ?? []).filter((agent) => agent.enabled && agent.launchKind !== 'custom' && agent.id !== 'pi')
  const readyAgents = externalAgents.filter(isReadyExternalAgent)
  const adapterPendingAgents = externalAgents.filter(isAdapterPendingExternalAgent)
  const discoveredAgents = [...readyAgents, ...adapterPendingAgents]
  const discoveredIds = new Set(discoveredAgents.map((a) => a.runtimeId ?? a.id))
  const moreAgents = externalAgents.filter((a) => !discoveredIds.has(a.runtimeId ?? a.id))

  const activePreset = PI_PROVIDER_PRESETS.find((p) => p.id === selectedPiProviderId) ?? PI_PROVIDER_PRESETS[0]
  const existingProvider = settings?.ai.providers?.find(
    (p) => p.id === activePreset.id || p.baseUrl.replace(/\/+$/, '') === activePreset.baseUrl.replace(/\/+$/, '')
  )
  const piConfigured = Boolean(settings?.ai.enabled && settings?.ai.model)
  const piStatus = piConfigured && (
    piNotice?.ok
      ? <span className="ob-ok-tag"><Check className="my-check-draw" size={13} /><span>已获取模型列表</span></span>
      : <span className="ob-r-sub">已配置</span>
  )
  const retryPi = piNotice?.ok === false
  const zeroCli = discoveredAgents.length === 0

  async function installRuntime(agent: AcpAgentStatus): Promise<void> {
    if (!hasIpc || pendingAction !== null || piSaving) return
    const id = agent.runtimeId ?? agent.id
    setPendingAction(id)
    setRowNotice(null)
    try {
      const result = await api.acpRuntimeSetup(id)
      if (!mounted.current) return
      if (result.agents) onAgentsChange(result.agents)
      if (!result.ok) {
        setRowNotice({ id, ok: false, text: result.error ?? '安装未完成，请稍后在设置中重试。' })
        return
      }
      if (!result.agents) {
        const refreshed = await api.acpAgents()
        if (mounted.current && refreshed.ok && refreshed.agents) onAgentsChange(refreshed.agents)
      }
      onSelectAgent(id)
      useLocalExecutionSlot.getState().setDefaultSlot({ runtimeKind: toCruxRuntimeKind(id), runtimeId: id })
      setRowNotice({ id, ok: true, text: `${agent.name} 已就绪` })
    } catch (reason) {
      if (mounted.current) {
        setRowNotice({ id, ok: false, text: reason instanceof Error ? reason.message : '安装未完成，请稍后重试。' })
      }
    } finally {
      if (mounted.current) setPendingAction(null)
    }
  }

  function copyInstallCommand(id: string, command: string): void {
    void navigator.clipboard?.writeText(command).then(() => {
      if (!mounted.current) return
      setCopiedId(id)
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => {
        if (mounted.current) setCopiedId(null)
      }, 1800)
    }).catch(() => undefined)
  }

  async function savePiQuickSetup(): Promise<void> {
    if (!hasIpc || piSaving || pendingAction !== null) return
    const currentAi = useApp.getState().settings?.ai
    if (!currentAi) {
      setPiNotice({ ok: false, text: '设置尚未加载，请稍后重试。' })
      return
    }
    const trimmedKey = piKey.trim()
    const hasSavedKey = Boolean(existingProvider && (existingProvider.apiKeyEncrypted || existingProvider.apiKey))
    if (!activePreset.local && !trimmedKey && !hasSavedKey) {
      setPiNotice({ ok: false, text: `请先输入 ${activePreset.label} 的 API Key。` })
      return
    }

    setPiSaving(true)
    setPiNotice(null)
    try {
      const providers = currentAi.providers ?? []
      const baseProvider: ModelProvider = existingProvider
        ? {
            ...existingProvider,
            enabled: true,
            ...(trimmedKey ? { apiKey: trimmedKey, apiKeyEncrypted: false } : {})
          }
        : {
            id: activePreset.id,
            name: activePreset.name,
            group: '官方供应商',
            baseUrl: activePreset.baseUrl,
            apiFormat: activePreset.apiFormat,
            apiKey: activePreset.local ? '' : trimmedKey,
            apiKeyEncrypted: false,
            enabled: true,
            models: [],
            status: 'untested'
          }

      let fetched: ModelFetchResult
      try {
        fetched = await api.aiFetchModels(baseProvider)
      } catch (cause) {
        fetched = { ok: false, error: cause instanceof Error ? cause.message : String(cause) }
      }
      if (!mounted.current) return
      if (!fetched.ok && /\bHTTP\s+(401|403)\b/i.test(fetched.error ?? '')) {
        setPiNotice({ ok: false, text: '密钥认证未通过，请检查 API Key 后重试。' })
        return
      }
      const catalog = fetched.ok ? fetched.models?.filter(model => model.id.trim()) : undefined
      const selectedModel = catalog?.find(model => model.id === activePreset.defaultModel) ?? catalog?.[0]
      if (!selectedModel && activePreset.local) {
        setPiNotice({ ok: false, text: fetched.ok ? '未找到本机模型，请拉取模型后重试。' : '无法读取本机模型，请检查 Ollama 后重试。' })
        return
      }

      // Remote presets can be saved offline. Only an actual catalog result confirms a model.
      const chosenModelId = selectedModel?.id ?? activePreset.defaultModel
      const fetchedModels = selectedModel && catalog ? catalog.map(model => ({ ...model, enabled: true })) : baseProvider.models
      const nextModels = fetchedModels.some((m) => m.id === chosenModelId)
        ? fetchedModels
        : [...fetchedModels, { id: chosenModelId, name: chosenModelId, enabled: true }]
      const updatedProvider: ModelProvider = { ...baseProvider, models: nextModels, enabled: true }
      const nextProviders = providers.some((p) => p.id === updatedProvider.id)
        ? providers.map((p) => (p.id === updatedProvider.id ? updatedProvider : p))
        : [...providers, updatedProvider]

      await saveSettings({
        ai: {
          ...currentAi,
          enabled: true,
          activeProviderId: updatedProvider.id,
          baseUrl: updatedProvider.baseUrl,
          apiFormat: updatedProvider.apiFormat,
          apiKey: updatedProvider.apiKey,
          apiKeyEncrypted: updatedProvider.apiKeyEncrypted,
          model: chosenModelId,
          providers: nextProviders
        }
      })
      if (!mounted.current) return
      setPiKey('')
      if (!selectedModel) {
        setPiNotice({ ok: false, text: '模型列表读取失败，请重试。' })
        return
      }
      useLocalExecutionSlot.getState().setDefaultSlot({ runtimeKind: 'custom', runtimeId: 'pi' })
      onSelectAgent('pi')
      setPiNotice({ ok: true, text: `${activePreset.label} · ${chosenModelId}` })
    } catch {
      if (mounted.current) setPiNotice({ ok: false, text: '保存配置失败，请重试。' })
    } finally {
      if (mounted.current) setPiSaving(false)
    }
  }

  const piInlineControls = (
    <div className="ob-pi-inline">
      <div className="ob-prov-pills" role="radiogroup" aria-label="模型提供商">
        {PI_PROVIDER_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className="ob-prov-pill"
            aria-pressed={preset.id === activePreset.id}
            disabled={piSaving}
            onClick={() => {
              onSelectPiProvider(preset.id)
              setPiNotice(null)
            }}
          >
            <OnboardingProviderGlyph id={preset.id} size={14} />
            <span>{preset.label}</span>
          </button>
        ))}
      </div>

      {activePreset.local ? (
        <div className="ob-inline-input-row">
          <div className="ob-r-sub ob-flex-1">
            Ollama · <span className="ob-r-mono">localhost:11434</span>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={!hasIpc || piSaving}
            onClick={() => void savePiQuickSetup()}
          >
            {piSaving && <Loader2 size={13} className="motion-safe:animate-spin" />}
            {retryPi ? '重试' : piConfigured && settings?.ai.activeProviderId === 'ollama' ? '重新连接' : '一键连接'}
          </Button>
        </div>
      ) : (
        <div className="ob-inline-input-row">
          <input
            type="password"
            className="my-input ob-key-input"
            aria-label={`${activePreset.label} API Key`}
            placeholder={
              existingProvider?.apiKeyEncrypted
                ? `${activePreset.label} API Key · 已保存`
                : `${activePreset.label} API Key`
            }
            value={piKey}
            disabled={!hasIpc || piSaving}
            autoComplete="new-password"
            spellCheck={false}
            onChange={(e) => {
              setPiKey(e.target.value)
              setPiNotice(null)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void savePiQuickSetup()
              }
            }}
          />
          <Button
            variant="outline"
            disabled={!hasIpc || piSaving}
            onClick={() => void savePiQuickSetup()}
          >
            {piSaving && <Loader2 size={13} className="motion-safe:animate-spin" />}
            {retryPi ? '重试' : '接入'}
          </Button>
        </div>
      )}

      <DisclosureGrid open={Boolean(piNotice)}>
        {visiblePiNotice && (
          <p
            role={visiblePiNotice.ok ? 'status' : 'alert'}
            className={`ob-inline-note break-words${visiblePiNotice.ok ? ' is-ok' : ' is-err'}`}
          >
            {visiblePiNotice.text}
          </p>
        )}
      </DisclosureGrid>
    </div>
  )

  if (zeroCli) {
    return (
      <div className="ob-step-block">
        <div className="ob-title-row">
          <h1 className="ob-step-title">启用内置 AI 助手</h1>
          {hasIpc && (
            <button
              type="button"
              className="ob-icon-refresh"
              aria-label="重新扫描本机智能体"
              title="重新扫描本机智能体"
              disabled={loading || pendingAction !== null}
              onClick={() => void onRefresh()}
            >
              <RefreshCw size={14} className={loading ? 'motion-safe:animate-spin' : undefined} />
            </button>
          )}
        </div>

        {loadError && (
          <p role="alert" className="ob-inline-note is-err">{loadError}</p>
        )}

        <div className="ob-pi-head">
          <span className="ob-r-icon"><ToolBrandIcon brand="pi" size={20} /></span>
          <div className="ob-r-copy">
            <div className="ob-r-title">Pi 内置助手</div>
          </div>
          {piStatus}
        </div>

        {piInlineControls}

        {moreAgents.length > 0 && (
          <button
            type="button"
            className="ob-more-toggle ob-mt-16"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((v) => !v)}
          >
            <Plus size={14} aria-hidden="true" />
            <span>更多本机智能体</span>
            <span className={`ob-r-trail ob-chev${moreOpen ? ' is-open' : ''}`}>
              <ChevronDown size={14} />
            </span>
          </button>
        )}

        <DisclosureGrid open={moreOpen && moreAgents.length > 0}>
          <div className="ob-more-hint">
            {moreAgents.length > 0 && (
              <div className="ob-hairline-list ob-mt-8">
                {moreAgents.slice(0, 4).map((agent) => {
                  const id = agent.runtimeId ?? agent.id
                  const hint = installHintFor(agent)
                  const installable = canInstallRuntime(agent)
                  const busyRow = pendingAction === id
                  return (
                    <div key={id} className="ob-hl-row">
                      <span className="ob-r-icon"><ToolBrandIcon brand={agent.id} size={17} /></span>
                      <div className="ob-r-copy">
                        <div className="ob-r-title">{agent.name}</div>
                        <div className="ob-r-mono">{hint}</div>
                      </div>
                      <span className="ob-r-trail">
                        {installable ? (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={!hasIpc || pendingAction !== null || piSaving}
                            onClick={() => void installRuntime(agent)}
                          >
                            {busyRow ? <Loader2 size={13} className="motion-safe:animate-spin" /> : <Download size={13} />}
                            安装
                          </Button>
                        ) : hint.startsWith('npm ') || hint.startsWith('irm ') ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => copyInstallCommand(id, hint)}
                          >
                            <CopyMorphIcon copied={copiedId === id} />
                            <span className="ob-copy-label" aria-live="polite">{copiedId === id ? '已复制' : '复制命令'}</span>
                          </Button>
                        ) : null}
                      </span>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </DisclosureGrid>
      </div>
    )
  }

  return (
    <div className="ob-step-block">
      <div className="ob-title-row">
        <h1 className="ob-step-title">本机智能体（{discoveredAgents.length}）</h1>
        {hasIpc && (
          <button
            type="button"
            className="ob-icon-refresh"
            aria-label="重新扫描本机智能体"
            title="重新扫描本机智能体"
            disabled={loading || pendingAction !== null}
            onClick={() => void onRefresh()}
          >
            <RefreshCw size={14} className={loading ? 'motion-safe:animate-spin' : undefined} />
          </button>
        )}
      </div>

      {loadError && <p role="alert" className="ob-inline-note is-err">{loadError}</p>}

      <div className="ob-hairline-list">
        {discoveredAgents.map((agent) => {
          const id = agent.runtimeId ?? agent.id
          const ready = isReadyExternalAgent(agent)
          const isDef = ready && id === selectedAgentId
          const busyRow = pendingAction === id
          const needsLogin = agent.health === 'auth_required'
          return (
            <div
              key={id}
              className={`ob-hl-row${ready ? ' is-click' : ''}${isDef ? ' is-selected' : ''}`}
              role={ready ? 'button' : undefined}
              tabIndex={ready ? 0 : undefined}
              aria-pressed={ready ? isDef : undefined}
              onMouseEnter={() => onHoverAgent(id)}
              onMouseLeave={() => onHoverAgent(null)}
              onFocus={() => onHoverAgent(id)}
              onBlur={() => onHoverAgent(null)}
              onClick={() => {
                if (!ready) return
                onSelectAgent(id)
                useLocalExecutionSlot.getState().setDefaultSlot({
                  runtimeKind: toCruxRuntimeKind(id),
                  runtimeId: id
                })
              }}
              onKeyDown={(e) => {
                if (!ready) return
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  onSelectAgent(id)
                  useLocalExecutionSlot.getState().setDefaultSlot({
                    runtimeKind: toCruxRuntimeKind(id),
                    runtimeId: id
                  })
                }
              }}
            >
              <span className="ob-r-icon"><ToolBrandIcon brand={agent.id} size={18} /></span>
              <div className="ob-r-copy">
                <div className="ob-r-title-row">
                  <span className="ob-r-title">{agent.name}</span>
                  {isDef && <span className="ob-def-badge">默认</span>}
                </div>
                <div className="ob-r-sub">
                  {ready ? sourceTagFor(agent) : '已检测到本机 CLI · 需安装适配器'}
                </div>
              </div>
              <span className="ob-r-trail">
                {ready ? (
                  <span className={needsLogin ? 'ob-warn-tag' : 'ob-ok-tag'}>
                    {!needsLogin && <Check size={13} strokeWidth={2.2} />}
                    <span>{needsLogin ? '需登录' : '已就绪'}</span>
                  </span>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!hasIpc || pendingAction !== null || piSaving}
                    onClick={(e) => {
                      e.stopPropagation()
                      void installRuntime(agent)
                    }}
                  >
                    {busyRow && <Loader2 size={13} className="motion-safe:animate-spin" />}
                    {busyRow ? '启用中' : '启用'}
                  </Button>
                )}
              </span>
            </div>
          )
        })}
      </div>

      {rowNotice && (
        <p role={rowNotice.ok ? 'status' : 'alert'} className={`ob-inline-note${rowNotice.ok ? ' is-ok' : ' is-err'}`}>
          {rowNotice.text}
        </p>
      )}

      <button
        type="button"
        className="ob-more-toggle"
        aria-expanded={moreOpen}
        onClick={() => setMoreOpen((v) => !v)}
      >
        <Plus size={14} aria-hidden="true" />
        <span>添加更多智能体</span>
        <span className="ob-muted-strip" aria-hidden="true">
          <ToolBrandIcon brand="pi" size={14} />
          {moreAgents.slice(0, 3).map((item) => (
            <ToolBrandIcon key={item.runtimeId ?? item.id} brand={item.id} size={14} />
          ))}
        </span>
        <span className={`ob-r-trail ob-chev${moreOpen ? ' is-open' : ''}`}>
          <ChevronDown size={14} />
        </span>
      </button>

      <DisclosureGrid open={moreOpen}>
        <div className="ob-hairline-list ob-mt-4">
          <div className="ob-hl-row">
            <span className="ob-r-icon"><ToolBrandIcon brand="pi" size={18} /></span>
            <div className="ob-r-copy">
              <div className="ob-r-title">Pi 内置助手</div>
            </div>
            <span className="ob-r-trail">
              {piStatus}
              <Button variant="outline" size="sm" aria-expanded={inlinePiOpen} onClick={() => setInlinePiOpen((v) => !v)}>
                {inlinePiOpen ? '收起' : '配置'}
              </Button>
            </span>
          </div>
          <DisclosureGrid open={inlinePiOpen} innerClassName="ob-more-pi-wrap">
            {piInlineControls}
          </DisclosureGrid>
          {moreAgents.slice(0, 4).map((agent) => {
            const id = agent.runtimeId ?? agent.id
            const hint = installHintFor(agent)
            const installable = canInstallRuntime(agent)
            const busyRow = pendingAction === id
            return (
              <div key={id} className="ob-hl-row">
                <span className="ob-r-icon"><ToolBrandIcon brand={agent.id} size={17} /></span>
                <div className="ob-r-copy">
                  <div className="ob-r-title">{agent.name}</div>
                  <div className="ob-r-mono">{hint}</div>
                </div>
                <span className="ob-r-trail">
                  {installable ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!hasIpc || pendingAction !== null || piSaving}
                      onClick={() => void installRuntime(agent)}
                    >
                      {busyRow ? <Loader2 size={13} className="motion-safe:animate-spin" /> : <Download size={13} />}
                      安装
                    </Button>
                  ) : hint.startsWith('npm ') || hint.startsWith('irm ') ? (
                    <Button variant="ghost" size="sm" onClick={() => copyInstallCommand(id, hint)}>
                      <CopyMorphIcon copied={copiedId === id} />
                      <span className="ob-copy-label" aria-live="polite">{copiedId === id ? '已复制' : '复制命令'}</span>
                    </Button>
                  ) : null}
                </span>
              </div>
            )
          })}
        </div>
      </DisclosureGrid>
    </div>
  )
}
