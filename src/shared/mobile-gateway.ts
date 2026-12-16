import { z } from 'zod'
import type { ConversationThreadSummary } from './conversation/agent-binding'
import type {
  ConversationLifecycleEvent,
  ConversationRuntimeQuestion,
  ConversationRuntimeRequest,
  ConversationThreadCommand,
  ConversationThreadCommandState,
  ConversationThreadEventCursor,
  ConversationThreadHistoryPage,
  ConversationThreadSnapshot,
} from './conversation/command-runtime'
import type {
  ConversationCheckpointDiffResult,
  ConversationCommandState,
  ConversationWireEvent,
} from './conversation/desktop'
import type {
  ConversationDriverDescriptor,
  ConversationDriverSummary,
} from './conversation/driverCatalog'

export const MOBILE_GATEWAY_DEFAULT_PORT = 39610
export const MOBILE_GATEWAY_API_PREFIX = '/api/mobile/v1'
export const MOBILE_GATEWAY_WS_PATH = '/ws/mobile/v1'
export const MOBILE_GATEWAY_APP_BASE_PATH = '/mobile'
export const MOBILE_GATEWAY_DEEP_LINK_SCHEME = 'crux-mobile'

export const mobileGatewayBindModeSchema = z.enum(['loopback', 'lan', 'all'])
export type MobileGatewayBindMode = z.infer<typeof mobileGatewayBindModeSchema>

export const mobileDevicePlatformSchema = z.enum(['ios', 'android', 'web'])
export type MobileDevicePlatform = z.infer<typeof mobileDevicePlatformSchema>

export const mobileGatewayEndpointKindSchema = z.enum(['lan', 'tailscale', 'tunnel', 'loopback'])
export type MobileGatewayEndpointKind = z.infer<typeof mobileGatewayEndpointKindSchema>

export const mobileGatewayEndpointSchema = z.object({
  kind: mobileGatewayEndpointKindSchema,
  label: z.string().min(1).max(120),
  url: z.string().min(1).max(512),
  preferred: z.boolean().optional(),
}).strict()
export type MobileGatewayEndpoint = z.infer<typeof mobileGatewayEndpointSchema>

export const mobileGatewayConfigSchema = z.object({
  enabled: z.boolean(),
  bindMode: mobileGatewayBindModeSchema,
  port: z.number().int().min(1024).max(65535),
  requirePairingApproval: z.boolean(),
  customEndpointUrl: z.string().trim().max(512).optional(),
}).strict()
export type MobileGatewayConfig = z.infer<typeof mobileGatewayConfigSchema>

export const MOBILE_GATEWAY_DEFAULT_CONFIG: MobileGatewayConfig = {
  enabled: false,
  bindMode: 'lan',
  port: MOBILE_GATEWAY_DEFAULT_PORT,
  requirePairingApproval: false,
}

export const mobileGatewayConfigPatchSchema = z.object({
  enabled: z.boolean().optional(),
  bindMode: mobileGatewayBindModeSchema.optional(),
  port: z.number().int().min(1024).max(65535).optional(),
  requirePairingApproval: z.boolean().optional(),
  customEndpointUrl: z.string().trim().max(512).nullable().optional(),
}).strict()
export type MobileGatewayConfigPatch = z.infer<typeof mobileGatewayConfigPatchSchema>

export const mobilePairingSessionSchema = z.object({
  sessionId: z.string().min(1).max(128),
  code: z.string().min(16).max(256),
  shortCode: z.string().min(4).max(16),
  expiresAt: z.string().max(64),
  /** Pairing credentials MUST be carried exclusively in the `#pair?...` hash fragment. */
  pairUrl: z.string().min(1).max(2048),
  deepLinkUrl: z.string().min(1).max(2048),
  hostFingerprint: z.string().min(1).max(128),
}).strict()
export type MobilePairingSession = z.infer<typeof mobilePairingSessionSchema>

export const mobilePairedDeviceSchema = z.object({
  deviceId: z.string().min(1).max(128),
  name: z.string().min(1).max(120),
  platform: mobileDevicePlatformSchema,
  appVersion: z.string().max(64).optional(),
  createdAt: z.string().max(64),
  lastSeenAt: z.string().max(64),
  lastIp: z.string().max(128).optional(),
  online: z.boolean(),
  activeConnections: z.number().int().nonnegative().safe(),
}).strict()
export type MobilePairedDevice = z.infer<typeof mobilePairedDeviceSchema>

export const mobilePendingPairingApprovalSchema = z.object({
  requestId: z.string().min(1).max(128),
  deviceName: z.string().min(1).max(120),
  platform: mobileDevicePlatformSchema,
  shortCode: z.string().min(4).max(16),
  remoteIp: z.string().max(128),
  createdAt: z.string().max(64),
  expiresAt: z.string().max(64),
}).strict()
export type MobilePendingPairingApproval = z.infer<typeof mobilePendingPairingApprovalSchema>

export const mobileGatewayStatusSchema = z.object({
  enabled: z.boolean(),
  running: z.boolean(),
  bindMode: mobileGatewayBindModeSchema,
  port: z.number().int().min(1024).max(65535),
  requirePairingApproval: z.boolean(),
  customEndpointUrl: z.string().max(512).optional(),
  hostId: z.string().min(1).max(128),
  hostName: z.string().min(1).max(200),
  hostFingerprint: z.string().min(1).max(128),
  endpoints: z.array(mobileGatewayEndpointSchema).max(32),
  connectedDeviceCount: z.number().int().nonnegative().safe(),
  pairedDeviceCount: z.number().int().nonnegative().safe(),
  pendingPairingRequests: z.array(mobilePendingPairingApprovalSchema).max(32),
  activePairingSession: mobilePairingSessionSchema.nullable(),
  lastError: z.string().max(500).optional(),
}).strict()
export type MobileGatewayStatus = z.infer<typeof mobileGatewayStatusSchema>

export const mobileGatewayStatusEventSchema = z.object({
  status: mobileGatewayStatusSchema,
  devices: z.array(mobilePairedDeviceSchema).max(64).optional(),
  reason: z.enum(['status', 'pairing', 'device', 'connection']),
}).strict()
export type MobileGatewayStatusEvent = z.infer<typeof mobileGatewayStatusEventSchema>

/* ---------------- Daemon RPC Contract ---------------- */

export const MOBILE_GATEWAY_DAEMON = {
  status: 'mobile.gateway.status',
  configure: 'mobile.gateway.configure',
  pairCreate: 'mobile.gateway.pair.create',
  pairCancel: 'mobile.gateway.pair.cancel',
  pairApprove: 'mobile.gateway.pair.approve',
  pairReject: 'mobile.gateway.pair.reject',
  devicesList: 'mobile.gateway.devices.list',
  deviceRevoke: 'mobile.gateway.devices.revoke',
  devicesRevokeAll: 'mobile.gateway.devices.revokeAll',
} as const

export type MobileGatewayDaemonMethod = (typeof MOBILE_GATEWAY_DAEMON)[keyof typeof MOBILE_GATEWAY_DAEMON]

export const MOBILE_GATEWAY_MUTATING_METHODS: readonly MobileGatewayDaemonMethod[] = [
  MOBILE_GATEWAY_DAEMON.configure,
  MOBILE_GATEWAY_DAEMON.pairCreate,
  MOBILE_GATEWAY_DAEMON.pairCancel,
  MOBILE_GATEWAY_DAEMON.pairApprove,
  MOBILE_GATEWAY_DAEMON.pairReject,
  MOBILE_GATEWAY_DAEMON.deviceRevoke,
  MOBILE_GATEWAY_DAEMON.devicesRevokeAll,
]

const empty = z.object({}).strict()
const safeId = z.string().min(1).max(128).regex(/^[\w.-]+$/)

export const mobileGatewayRequests = {
  [MOBILE_GATEWAY_DAEMON.status]: empty,
  [MOBILE_GATEWAY_DAEMON.configure]: mobileGatewayConfigPatchSchema,
  [MOBILE_GATEWAY_DAEMON.pairCreate]: empty,
  [MOBILE_GATEWAY_DAEMON.pairCancel]: empty,
  [MOBILE_GATEWAY_DAEMON.pairApprove]: z.object({ requestId: safeId }).strict(),
  [MOBILE_GATEWAY_DAEMON.pairReject]: z.object({ requestId: safeId }).strict(),
  [MOBILE_GATEWAY_DAEMON.devicesList]: empty,
  [MOBILE_GATEWAY_DAEMON.deviceRevoke]: z.object({ deviceId: safeId }).strict(),
  [MOBILE_GATEWAY_DAEMON.devicesRevokeAll]: empty,
} as const

export const mobileGatewayResults = {
  [MOBILE_GATEWAY_DAEMON.status]: mobileGatewayStatusSchema,
  [MOBILE_GATEWAY_DAEMON.configure]: mobileGatewayStatusSchema,
  [MOBILE_GATEWAY_DAEMON.pairCreate]: mobilePairingSessionSchema,
  [MOBILE_GATEWAY_DAEMON.pairCancel]: z.object({ cancelled: z.boolean() }).strict(),
  [MOBILE_GATEWAY_DAEMON.pairApprove]: z.object({
    approved: z.boolean(),
    device: mobilePairedDeviceSchema.optional(),
  }).strict(),
  [MOBILE_GATEWAY_DAEMON.pairReject]: z.object({ rejected: z.boolean() }).strict(),
  [MOBILE_GATEWAY_DAEMON.devicesList]: z.object({
    devices: z.array(mobilePairedDeviceSchema).max(64),
  }).strict(),
  [MOBILE_GATEWAY_DAEMON.deviceRevoke]: z.object({ revoked: z.boolean() }).strict(),
  [MOBILE_GATEWAY_DAEMON.devicesRevokeAll]: z.object({
    revokedCount: z.number().int().nonnegative().safe(),
  }).strict(),
} as const

/* ---------------- Desktop Preload / IPC API ---------------- */

export type MobileGatewayIpcResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code?: string; readonly error: string }

export interface MobileGatewayDesktopApi {
  getStatus: () => Promise<MobileGatewayIpcResult<MobileGatewayStatus>>
  configure: (patch: MobileGatewayConfigPatch) => Promise<MobileGatewayIpcResult<MobileGatewayStatus>>
  createPairingSession: () => Promise<MobileGatewayIpcResult<MobilePairingSession>>
  cancelPairingSession: () => Promise<MobileGatewayIpcResult<{ cancelled: boolean }>>
  approvePairing: (requestId: string) => Promise<MobileGatewayIpcResult<{ approved: boolean; device?: MobilePairedDevice }>>
  rejectPairing: (requestId: string) => Promise<MobileGatewayIpcResult<{ rejected: boolean }>>
  listDevices: () => Promise<MobileGatewayIpcResult<{ devices: MobilePairedDevice[] }>>
  revokeDevice: (deviceId: string) => Promise<MobileGatewayIpcResult<{ revoked: boolean }>>
  revokeAllDevices: () => Promise<MobileGatewayIpcResult<{ revokedCount: number }>>
  subscribe: (listener: (event: MobileGatewayStatusEvent) => void) => () => void
}

/* ---------------- Mobile REST API (/api/mobile/v1/*) ---------------- */

export interface MobileApiSuccess<T> {
  readonly ok: true
  readonly data: T
}

export interface MobileApiError {
  readonly ok: false
  readonly code: string
  readonly error: string
  readonly commandId?: string
  readonly outcome?: 'not-admitted' | 'unknown'
}

export type MobileApiResponse<T> = MobileApiSuccess<T> | MobileApiError

export const mobileThemeSchema = z.enum(['light', 'dark', 'midnight'])
export type MobileTheme = z.infer<typeof mobileThemeSchema>

export const mobileFontSizeSchema = z.enum(['small', 'standard', 'large'])
export type MobileFontSize = z.infer<typeof mobileFontSizeSchema>

export interface MobileHostInfo {
  readonly hostId: string
  readonly hostName: string
  readonly hostFingerprint: string
  readonly appVersion: string
  readonly theme: MobileTheme
  readonly fontSize: MobileFontSize
  readonly endpoints: readonly MobileGatewayEndpoint[]
  readonly capabilities: readonly string[]
}

export const mobilePairExchangeRequestSchema = z.object({
  code: z.string().trim().min(4).max(256),
  deviceName: z.string().trim().min(1).max(120),
  platform: mobileDevicePlatformSchema,
  appVersion: z.string().trim().max(64).optional(),
}).strict()
export type MobilePairExchangeRequest = z.infer<typeof mobilePairExchangeRequestSchema>

export type MobilePairExchangeResponse =
  | {
      readonly status: 'paired'
      readonly deviceToken: string
      readonly device: MobilePairedDevice
      readonly host: MobileHostInfo
    }
  | {
      readonly status: 'pending_approval'
      readonly requestId: string
      readonly shortCode: string
      readonly expiresAt: string
    }

export type MobilePairStatusResponse =
  | {
      readonly status: 'pending'
      readonly requestId: string
      readonly shortCode: string
      readonly expiresAt: string
    }
  | {
      readonly status: 'approved'
      readonly deviceToken: string
      readonly device: MobilePairedDevice
      readonly host: MobileHostInfo
    }
  | {
      readonly status: 'rejected' | 'expired'
      readonly requestId: string
    }

export interface MobileWsTicketResponse {
  readonly ticket: string
  readonly expiresAt: string
}

export interface MobileProjectSummary {
  readonly projectId: string
  readonly name: string
  readonly cwd: string
  readonly source: 'work' | 'code'
  readonly isActive?: boolean
  readonly hasTrellis?: boolean
}

export interface MobileProjectsResponse {
  readonly projects: readonly MobileProjectSummary[]
}

export interface MobileDriversResponse {
  readonly drivers: readonly ConversationDriverSummary[]
}

export interface MobileDriverDescriptorResponse {
  readonly instanceId: string
  readonly descriptor: ConversationDriverDescriptor
}

export const mobileThreadFilterSchema = z.enum(['all', 'running', 'awaiting_approval', 'unread'])
export type MobileThreadFilter = z.infer<typeof mobileThreadFilterSchema>

export interface MobileThreadSummary {
  readonly threadId: string
  readonly projectId: string
  readonly projectName: string
  readonly cwd: string
  readonly source: 'work' | 'code'
  readonly title: string
  readonly providerInstanceId: string
  readonly model: string
  readonly runtimeMode: string
  readonly interactionMode: string
  readonly status: 'idle' | 'running' | 'queued' | 'paused' | 'pending-reconciliation' | 'awaiting_approval' | 'error'
  readonly latestRunStatus?: string | null
  readonly pendingApprovalCount: number
  readonly unread: boolean
  readonly pinnedAt: string | null
  readonly archivedAt: string | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly lastMessagePreview?: string
  readonly tags?: readonly string[]
  readonly thread: ConversationThreadSummary
}

export interface MobileThreadsResponse {
  readonly threads: readonly MobileThreadSummary[]
  readonly totalPendingApprovals: number
}

const mobileModelOptionsSchema = z.array(z.object({
  id: z.string().min(1).max(200),
  value: z.union([z.string().min(1).max(200), z.boolean()]),
}).strict()).min(1).max(32)

export const mobileCreateThreadRequestSchema = z.object({
  projectId: z.string().min(1).max(128).optional(),
  cwd: z.string().min(1).max(4096).optional(),
  title: z.string().max(500).optional(),
  text: z.string().min(1).max(120_000),
  model: z.string().min(1).max(8192),
  instanceId: z.string().min(1).max(64).regex(/^[\w.-]+$/),
  commandId: z.string().uuid(),
  messageId: z.string().uuid().optional(),
  runtimeMode: z.enum(['approval-required', 'auto-accept-edits', 'auto', 'full-access']).optional(),
  interactionMode: z.enum(['default', 'plan']).optional(),
  options: mobileModelOptionsSchema.optional(),
  tags: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
}).strict()
export type MobileCreateThreadRequest = z.infer<typeof mobileCreateThreadRequestSchema>

export type MobileCreateThreadResponse = ConversationCommandState

export interface MobileThreadDetailResponse {
  readonly snapshot: ConversationThreadSnapshot
  readonly projectId: string
  readonly projectRoot: string
  readonly projectName: string
  readonly source: 'work' | 'code'
}

export type MobileThreadHistoryResponse = ConversationThreadHistoryPage

export type MobileThreadEventsResponse =
  | {
      readonly kind: 'events'
      readonly cursor: ConversationThreadEventCursor
      readonly events: ReadonlyArray<{ readonly sequence: number; readonly event: ConversationWireEvent | ConversationLifecycleEvent }>
      readonly nextSequence: number
      readonly hasMore: boolean
    }
  | {
      readonly kind: 'reset'
      readonly snapshot: ConversationThreadSnapshot
    }

export type MobileThreadDiffResponse = ConversationCheckpointDiffResult

export type MobileThreadCommand =
  | Exclude<ConversationThreadCommand, { type: 'thread.stop' }>
  | (Extract<ConversationThreadCommand, { type: 'thread.stop' }> & { readonly runId: string })

export interface MobileThreadCommandRequest {
  readonly command: MobileThreadCommand
}

export interface MobileThreadCommandResponse {
  readonly receipt: ConversationThreadCommandState
}

export const mobileApprovalRiskLevelSchema = z.enum(['low', 'medium', 'high'])
export type MobileApprovalRiskLevel = z.infer<typeof mobileApprovalRiskLevelSchema>

export interface MobileApprovalOption {
  readonly decision: 'accept' | 'acceptForSession' | 'acceptAlways' | 'decline' | 'cancel'
  readonly label: string
  readonly optionId?: string
}

export interface MobileApprovalItem {
  readonly requestId: string
  readonly threadId: string
  readonly runId: string
  readonly generation: number
  readonly kind: 'approval' | 'user-input'
  readonly status: ConversationRuntimeRequest['status']
  readonly projectId: string
  readonly projectName: string
  readonly cwd: string
  readonly threadTitle: string
  readonly title: string
  readonly details?: string
  readonly requestKind?: string
  readonly options?: readonly MobileApprovalOption[]
  readonly questions?: readonly ConversationRuntimeQuestion[]
  readonly responseMode?: 'live' | 'message'
  readonly risk: {
    readonly level: MobileApprovalRiskLevel
    readonly reason?: string
  }
  readonly createdAt: string
  readonly expiresAt?: string
}

export interface MobileApprovalsResponse {
  readonly approvals: readonly MobileApprovalItem[]
}

export interface MobileTaskSummary {
  readonly dirName: string
  readonly title: string
  readonly status: string
  readonly priority: string
  readonly assignee: string
  readonly branch: string | null
  readonly phase: string
  readonly archived: boolean
  readonly jiraKey?: string
  readonly projectId: string
  readonly projectName: string
  readonly cwd: string
  readonly updatedAt?: number
}

export interface MobileTodoItem {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly priority: string
  readonly source: 'jira' | 'manual'
  readonly status: 'pending' | 'converted' | 'dismissed'
  readonly createdAt: string
  readonly filePath: string
  readonly jiraKey?: string
  readonly jiraUrl?: string
  readonly projectId: string
  readonly projectName: string
}

export interface MobileTasksResponse {
  readonly projectId: string | null
  readonly projectName: string | null
  readonly tasks: readonly MobileTaskSummary[]
  readonly todos: readonly MobileTodoItem[]
}

export const mobileTodoCreateRequestSchema = z.object({
  projectId: z.string().min(1).max(128).optional(),
  id: z.string().trim().min(1).max(120).regex(/^[\w.-]+$/).optional(),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(16_000).default(''),
  priority: z.enum(['P0', 'P1', 'P2', 'P3']).optional(),
  status: z.enum(['pending', 'converted', 'dismissed']).optional(),
}).strict()
export type MobileTodoCreateRequest = z.infer<typeof mobileTodoCreateRequestSchema>

export const mobileTodoPatchRequestSchema = z.object({
  projectId: z.string().min(1).max(128).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(16_000).optional(),
  priority: z.enum(['P0', 'P1', 'P2', 'P3']).optional(),
  status: z.enum(['pending', 'converted', 'dismissed']).optional(),
}).strict()
export type MobileTodoPatchRequest = z.infer<typeof mobileTodoPatchRequestSchema>

export interface MobileSelfDeviceResponse {
  readonly device: MobilePairedDevice
  readonly host: MobileHostInfo
}

export interface MobileDisconnectResponse {
  readonly disconnected: true
}

/* ---------------- Mobile WebSocket Protocol (/ws/mobile/v1) ---------------- */

export const mobileWsClientFrameSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ping'), ts: z.number().finite().optional() }).strict(),
  z.object({ type: z.literal('subscribe.inbox') }).strict(),
  z.object({
    type: z.literal('subscribe.thread'),
    threadId: z.string().min(1).max(200).regex(/^[\w.-]+$/),
    storageId: z.string().min(1).max(200).optional(),
    sinceSequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  }).strict(),
  z.object({
    type: z.literal('unsubscribe.thread'),
    threadId: z.string().min(1).max(200).regex(/^[\w.-]+$/),
  }).strict(),
])
export type MobileWsClientFrame = z.infer<typeof mobileWsClientFrameSchema>

export type MobileWsServerFrame =
  | { readonly type: 'ready'; readonly deviceId: string; readonly hostId: string; readonly serverTime: string }
  | { readonly type: 'pong'; readonly ts: number }
  | { readonly type: 'inbox.changed'; readonly pendingApprovalCount: number; readonly reason: string }
  | {
      readonly type: 'thread.delta'
      readonly threadId: string
      readonly cursor: ConversationThreadEventCursor
      readonly events: ReadonlyArray<{ readonly sequence: number; readonly event: ConversationWireEvent | ConversationLifecycleEvent }>
      readonly nextSequence: number
      readonly hasMore: boolean
    }
  | {
      readonly type: 'thread.reset'
      readonly threadId: string
      readonly snapshot: ConversationThreadSnapshot
    }
  | { readonly type: 'host.revoked'; readonly reason: string }
  | { readonly type: 'error'; readonly code: string; readonly message: string }
