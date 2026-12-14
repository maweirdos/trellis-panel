import {
  MOBILE_GATEWAY_API_PREFIX,
  type MobileApiResponse,
  type MobileApprovalsResponse,
  type MobileCreateThreadRequest,
  type MobileCreateThreadResponse,
  type MobileDisconnectResponse,
  type MobileDriverDescriptorResponse,
  type MobileDriversResponse,
  type MobileFontSize,
  type MobileGatewayEndpoint,
  type MobileGatewayEndpointKind,
  type MobileHostInfo,
  type MobilePairExchangeRequest,
  type MobilePairExchangeResponse,
  type MobilePairStatusResponse,
  type MobileProjectsResponse,
  type MobileTasksResponse,
  type MobileTheme,
  type MobileThreadCommandResponse,
  type MobileThreadDetailResponse,
  type MobileThreadDiffResponse,
  type MobileThreadEventsResponse,
  type MobileThreadFilter,
  type MobileThreadHistoryResponse,
  type MobileThreadsResponse,
  type MobileTodoCreateRequest,
  type MobileTodoItem,
  type MobileTodoPatchRequest,
  type MobileWsTicketResponse,
} from '@shared/mobile-gateway'
import type { ConversationThreadCommand } from '@shared/conversation/command-runtime'

export interface SavedHost {
  readonly hostId: string
  readonly hostName: string
  readonly hostFingerprint: string
  readonly activeUrl: string
  readonly candidateUrls: readonly string[]
  readonly endpointKind: MobileGatewayEndpointKind
  readonly deviceId: string
  readonly deviceToken: string
  readonly pairedAt: string
  readonly lastLatencyMs?: number | null
  readonly hostTheme?: MobileTheme
  readonly hostFontSize?: MobileFontSize
}

export class MobileApiRequestError extends Error {
  readonly status: number
  readonly code: string
  readonly commandId?: string
  readonly outcome?: 'not-admitted' | 'unknown'
  readonly isNetworkError: boolean

  constructor(opts: {
    message: string
    status: number
    code: string
    commandId?: string
    outcome?: 'not-admitted' | 'unknown'
    isNetworkError?: boolean
  }) {
    super(opts.message)
    this.name = 'MobileApiRequestError'
    this.status = opts.status
    this.code = opts.code
    this.commandId = opts.commandId
    this.outcome = opts.outcome
    this.isNetworkError = Boolean(opts.isNetworkError)
  }

  get isAuthRevoked(): boolean {
    return (
      this.status === 401 ||
      this.code === 'E_UNAUTHORIZED' ||
      this.code === 'UNAUTHORIZED' ||
      this.code === 'DEVICE_REVOKED' ||
      this.code === 'INVALID_TOKEN'
    )
  }
}

export function inferEndpointKind(url: string, endpoints?: readonly MobileGatewayEndpoint[]): MobileGatewayEndpointKind {
  const normalized = url.replace(/\/+$/, '')
  const matched = endpoints?.find((ep) => ep.url.replace(/\/+$/, '') === normalized)
  if (matched) return matched.kind
  try {
    const parsed = new URL(normalized)
    const host = parsed.hostname.toLowerCase()
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return 'loopback'
    if (host.endsWith('.ts.net') || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return 'tailscale'
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) || host.endsWith('.local')) return 'lan'
    return 'tunnel'
  } catch {
    return 'lan'
  }
}

function joinApiUrl(baseUrl: string, path: string): string {
  const origin = baseUrl.replace(/\/+$/, '')
  const suffix = path.startsWith('/') ? path : `/${path}`
  return `${origin}${MOBILE_GATEWAY_API_PREFIX}${suffix}`
}

async function rawRequest<T>(
  baseUrl: string,
  path: string,
  opts: {
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
    token?: string
    body?: unknown
    timeoutMs?: number
    signal?: AbortSignal
  } = {},
): Promise<{ readonly data: T; readonly latencyMs: number }> {
  const started = performance.now()
  const controller = new AbortController()
  const timeoutMs = opts.timeoutMs ?? 15_000
  const timer = window.setTimeout(() => controller.abort(), timeoutMs)
  const onExternalAbort = (): void => controller.abort()
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true })

  try {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    }
    if (opts.token) {
      headers.Authorization = `Bearer ${opts.token}`
    }
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json'
    }

    const response = await fetch(joinApiUrl(baseUrl, path), {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
      cache: 'no-store',
    })

    const latencyMs = Math.max(1, Math.round(performance.now() - started))
    let parsed: MobileApiResponse<T> | null = null
    try {
      parsed = (await response.json()) as MobileApiResponse<T>
    } catch {
      parsed = null
    }

    if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
      if (parsed.ok) {
        return { data: parsed.data, latencyMs }
      }
      throw new MobileApiRequestError({
        message: parsed.error || `请求失败 (${response.status})`,
        status: response.status,
        code: parsed.code || 'API_ERROR',
        commandId: parsed.commandId,
        outcome: parsed.outcome,
      })
    }

    if (!response.ok) {
      throw new MobileApiRequestError({
        message:
          response.status === 401
            ? '设备令牌已失效或被桌面端撤销，请重新配对。'
            : response.status === 403
              ? '来源或权限被网关拒绝。'
              : `请求失败 (${response.status})`,
        status: response.status,
        code: response.status === 401 ? 'UNAUTHORIZED' : `HTTP_${response.status}`,
      })
    }

    throw new MobileApiRequestError({
      message: '网关返回了无法解析的响应格式。',
      status: response.status,
      code: 'INVALID_RESPONSE',
    })
  } catch (error) {
    if (error instanceof MobileApiRequestError) throw error
    const aborted = error instanceof DOMException && error.name === 'AbortError'
    throw new MobileApiRequestError({
      message: aborted ? '连接桌面主机超时，请检查网络或切换线路。' : '无法连接到桌面主机，请确认网关已开启且网络可达。',
      status: 0,
      code: aborted ? 'TIMEOUT' : 'NETWORK_ERROR',
      isNetworkError: true,
    })
  } finally {
    window.clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onExternalAbort)
  }
}

export async function requestHost<T>(
  host: SavedHost,
  path: string,
  opts: {
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
    body?: unknown
    timeoutMs?: number
    signal?: AbortSignal
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void
  } = {},
): Promise<{ readonly data: T; readonly latencyMs: number; readonly usedUrl: string }> {
  const orderedUrls = [host.activeUrl, ...host.candidateUrls.filter((u) => u !== host.activeUrl)]
  let lastError: unknown

  for (let i = 0; i < orderedUrls.length; i += 1) {
    const url = orderedUrls[i]
    try {
      const res = await rawRequest<T>(url, path, {
        method: opts.method,
        token: host.deviceToken,
        body: opts.body,
        timeoutMs: i === 0 ? opts.timeoutMs : Math.min(opts.timeoutMs ?? 12_000, 8_000),
        signal: opts.signal,
      })
      if (url !== host.activeUrl) {
        opts.onEndpointSwitch?.(url, res.latencyMs)
      }
      return { data: res.data, latencyMs: res.latencyMs, usedUrl: url }
    } catch (error) {
      lastError = error
      // Only failover on transport/timeout errors; never retry auth/4xx errors across endpoints
      if (!(error instanceof MobileApiRequestError) || !error.isNetworkError) {
        throw error
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new MobileApiRequestError({
        message: '所有主机地址均不可达。',
        status: 0,
        code: 'NETWORK_ERROR',
        isNetworkError: true,
      })
}

/* ---------------- Pairing Endpoints ---------------- */

export async function pairExchangeAcrossUrls(
  urls: readonly string[],
  payload: MobilePairExchangeRequest,
): Promise<{ readonly activeUrl: string; readonly latencyMs: number; readonly result: MobilePairExchangeResponse }> {
  const unique = [...new Set(urls.map((u) => u.replace(/\/+$/, '')).filter(Boolean))]
  if (unique.length === 0) {
    throw new MobileApiRequestError({
      message: '请提供桌面主机地址（如 http://192.168.x.x:39610）。',
      status: 0,
      code: 'NO_URL',
    })
  }
  let lastError: unknown
  for (const baseUrl of unique) {
    try {
      const res = await rawRequest<MobilePairExchangeResponse>(baseUrl, '/pair/exchange', {
        method: 'POST',
        body: payload,
        timeoutMs: 10_000,
      })
      return { activeUrl: baseUrl, latencyMs: res.latencyMs, result: res.data }
    } catch (error) {
      lastError = error
      if (!(error instanceof MobileApiRequestError) || !error.isNetworkError) {
        throw error
      }
    }
  }
  throw lastError
}

export async function pollPairStatus(baseUrl: string, requestId: string): Promise<MobilePairStatusResponse> {
  const res = await rawRequest<MobilePairStatusResponse>(baseUrl, `/pair/status/${encodeURIComponent(requestId)}`, {
    method: 'GET',
    timeoutMs: 10_000,
  })
  return res.data
}

/* ---------------- Authenticated Mobile API ---------------- */

export const mobileApi = {
  async createWsTicket(
    host: SavedHost,
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void,
  ): Promise<{ readonly ticket: MobileWsTicketResponse; readonly usedUrl: string; readonly latencyMs: number }> {
    const res = await requestHost<MobileWsTicketResponse>(host, '/ws-ticket', {
      method: 'POST',
      body: {},
      timeoutMs: 10_000,
      onEndpointSwitch,
    })
    return { ticket: res.data, usedUrl: res.usedUrl, latencyMs: res.latencyMs }
  },

  async getHostInfo(
    host: SavedHost,
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void,
  ): Promise<{ readonly data: MobileHostInfo; readonly latencyMs: number; readonly usedUrl: string }> {
    return requestHost<MobileHostInfo>(host, '/host', { onEndpointSwitch })
  },

  async getProjects(
    host: SavedHost,
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void,
  ): Promise<MobileProjectsResponse> {
    const res = await requestHost<MobileProjectsResponse>(host, '/projects', { onEndpointSwitch })
    return res.data
  },

  async getDrivers(
    host: SavedHost,
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void,
  ): Promise<MobileDriversResponse> {
    const res = await requestHost<MobileDriversResponse>(host, '/drivers', { onEndpointSwitch })
    return res.data
  },

  async describeDriver(
    host: SavedHost,
    instanceId: string,
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void,
  ): Promise<MobileDriverDescriptorResponse> {
    const res = await requestHost<MobileDriverDescriptorResponse>(
      host,
      `/drivers/${encodeURIComponent(instanceId)}`,
      { timeoutMs: 25_000, onEndpointSwitch },
    )
    return res.data
  },

  async listThreads(
    host: SavedHost,
    query: {
      readonly projectId?: string
      readonly filter?: MobileThreadFilter
      readonly q?: string
      readonly archived?: boolean
    } = {},
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void,
  ): Promise<MobileThreadsResponse> {
    const params = new URLSearchParams()
    if (query.projectId) params.set('projectId', query.projectId)
    if (query.filter && query.filter !== 'all') params.set('filter', query.filter)
    if (query.q?.trim()) params.set('q', query.q.trim())
    if (query.archived) params.set('archived', '1')
    const qs = params.toString()
    const res = await requestHost<MobileThreadsResponse>(host, `/threads${qs ? `?${qs}` : ''}`, { onEndpointSwitch })
    return res.data
  },

  async createThread(
    host: SavedHost,
    payload: MobileCreateThreadRequest,
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void,
  ): Promise<MobileCreateThreadResponse> {
    const res = await requestHost<MobileCreateThreadResponse>(host, '/threads', {
      method: 'POST',
      body: payload,
      timeoutMs: 30_000,
      onEndpointSwitch,
    })
    return res.data
  },

  async getThreadDetail(
    host: SavedHost,
    threadId: string,
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void,
  ): Promise<MobileThreadDetailResponse> {
    const res = await requestHost<MobileThreadDetailResponse>(
      host,
      `/threads/${encodeURIComponent(threadId)}`,
      { onEndpointSwitch },
    )
    return res.data
  },

  async getThreadHistory(
    host: SavedHost,
    threadId: string,
    query: { readonly beforeRunOrdinal: number; readonly storageId: string; readonly limit?: number },
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void,
  ): Promise<MobileThreadHistoryResponse> {
    const params = new URLSearchParams({
      beforeRunOrdinal: String(query.beforeRunOrdinal),
      storageId: query.storageId,
      limit: String(query.limit ?? 20),
    })
    const res = await requestHost<MobileThreadHistoryResponse>(
      host,
      `/threads/${encodeURIComponent(threadId)}/history?${params.toString()}`,
      { onEndpointSwitch },
    )
    return res.data
  },

  async getThreadEvents(
    host: SavedHost,
    threadId: string,
    query: { readonly sequence: number; readonly storageId: string; readonly limit?: number },
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void,
  ): Promise<MobileThreadEventsResponse> {
    const params = new URLSearchParams({
      sequence: String(query.sequence),
      storageId: query.storageId,
      limit: String(query.limit ?? 100),
    })
    const res = await requestHost<MobileThreadEventsResponse>(
      host,
      `/threads/${encodeURIComponent(threadId)}/events?${params.toString()}`,
      { onEndpointSwitch },
    )
    return res.data
  },

  async getThreadDiff(
    host: SavedHost,
    threadId: string,
    query: {
      readonly runId: string
      readonly fromPhase?: 'before' | 'after'
      readonly toPhase?: 'before' | 'after' | 'workspace'
      readonly ignoreWhitespace?: boolean
    },
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void,
  ): Promise<MobileThreadDiffResponse> {
    const params = new URLSearchParams({ runId: query.runId })
    if (query.fromPhase) params.set('fromPhase', query.fromPhase)
    if (query.toPhase) params.set('toPhase', query.toPhase)
    if (query.ignoreWhitespace) params.set('ignoreWhitespace', '1')
    const res = await requestHost<MobileThreadDiffResponse>(
      host,
      `/threads/${encodeURIComponent(threadId)}/diff?${params.toString()}`,
      { timeoutMs: 25_000, onEndpointSwitch },
    )
    return res.data
  },

  async sendCommand(
    host: SavedHost,
    threadId: string,
    command: ConversationThreadCommand,
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void,
  ): Promise<MobileThreadCommandResponse> {
    const res = await requestHost<MobileThreadCommandResponse>(
      host,
      `/threads/${encodeURIComponent(threadId)}/commands`,
      {
        method: 'POST',
        body: { command },
        timeoutMs: 30_000,
        onEndpointSwitch,
      },
    )
    return res.data
  },

  async listApprovals(
    host: SavedHost,
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void,
  ): Promise<MobileApprovalsResponse> {
    const res = await requestHost<MobileApprovalsResponse>(host, '/approvals', { onEndpointSwitch })
    return res.data
  },

  async listTasks(
    host: SavedHost,
    projectId?: string,
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void,
  ): Promise<MobileTasksResponse> {
    const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''
    const res = await requestHost<MobileTasksResponse>(host, `/tasks${qs}`, { onEndpointSwitch })
    return res.data
  },

  async createTodo(
    host: SavedHost,
    payload: MobileTodoCreateRequest,
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void,
  ): Promise<MobileTodoItem> {
    const res = await requestHost<MobileTodoItem | { todo: MobileTodoItem }>(host, '/todos', {
      method: 'POST',
      body: payload,
      onEndpointSwitch,
    })
    return 'todo' in res.data ? res.data.todo : res.data
  },

  async patchTodo(
    host: SavedHost,
    todoId: string,
    payload: MobileTodoPatchRequest,
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void,
  ): Promise<MobileTodoItem> {
    const res = await requestHost<MobileTodoItem | { todo: MobileTodoItem }>(
      host,
      `/todos/${encodeURIComponent(todoId)}`,
      {
        method: 'PATCH',
        body: payload,
        onEndpointSwitch,
      },
    )
    return 'todo' in res.data ? res.data.todo : res.data
  },

  async deleteTodo(
    host: SavedHost,
    todoId: string,
    projectId?: string,
    onEndpointSwitch?: (nextUrl: string, latencyMs: number) => void,
  ): Promise<void> {
    const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''
    await requestHost<unknown>(host, `/todos/${encodeURIComponent(todoId)}${qs}`, {
      method: 'DELETE',
      onEndpointSwitch,
    })
  },

  async disconnectSelf(host: SavedHost): Promise<void> {
    try {
      await requestHost<MobileDisconnectResponse>(host, '/devices/self/disconnect', {
        method: 'POST',
        body: {},
        timeoutMs: 4_000,
      })
    } catch {
      // Best-effort server revoke; local unpair still proceeds
    }
  },
}
