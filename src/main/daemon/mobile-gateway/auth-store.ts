import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import {
  MOBILE_GATEWAY_DEFAULT_CONFIG,
  mobileDevicePlatformSchema,
  mobileGatewayConfigSchema,
  type MobileDevicePlatform,
  type MobileGatewayConfig,
  type MobileGatewayConfigPatch,
  type MobileGatewayEndpoint,
  type MobilePairedDevice,
  type MobilePairingSession,
  type MobilePendingPairingApproval,
} from '../../../shared/mobile-gateway'
import { DaemonError } from '../../platform/errors'
import { readBounded, writeAtomic } from '../../platform/files'
import { protectedStorage as safeStorage } from '../../platform/protected-storage'
import { buildPairingUrls, canonicalCustomEndpoint, getHostDisplayName, normalizeRemoteIp } from './network'

export const MOBILE_GATEWAY_STATE_FILENAME = 'mobile-gateway.protected.json'
const PAIRING_TTL_MS = 5 * 60_000
const APPROVAL_TTL_MS = 3 * 60_000
const APPROVAL_PICKUP_TTL_MS = 60_000
const WS_TICKET_TTL_MS = 30_000
const MAX_FAILED_PAIR_ATTEMPTS = 5
const RATE_LIMIT_WINDOW_MS = 60_000
const RATE_LIMIT_MAX_ATTEMPTS = 5
const MAX_PAIRED_DEVICES = 64
const LAST_SEEN_PERSIST_INTERVAL_MS = 60_000

const storedDeviceSchema = z.object({
  deviceId: z.string().min(1).max(128),
  name: z.string().min(1).max(120),
  platform: mobileDevicePlatformSchema,
  appVersion: z.string().max(64).optional(),
  tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string().max(64),
  lastSeenAt: z.string().max(64),
  lastIp: z.string().max(128).optional(),
}).strict()

const persistedStateSchema = z.object({
  version: z.literal(1),
  config: mobileGatewayConfigSchema,
  hostId: z.string().uuid(),
  hostSecret: z.string().regex(/^[a-f0-9]{64}$/),
  devices: z.array(storedDeviceSchema).max(MAX_PAIRED_DEVICES),
}).strict()

const envelopeSchema = z.object({
  version: z.literal(1),
  enabled: z.boolean(),
  ciphertext: z.string().min(1).max(2 * 1024 * 1024),
}).strict()

type StoredDevice = z.infer<typeof storedDeviceSchema>
type PersistedState = z.infer<typeof persistedStateSchema>

interface ActivePairingInternal {
  readonly sessionId: string
  readonly code: string
  readonly codeHash: string
  readonly shortCode: string
  readonly shortCodeHash: string
  readonly expiresAtMs: number
  readonly pairUrl: string
  readonly deepLinkUrl: string
  readonly hostFingerprint: string
  failedAttempts: number
}

interface PendingApprovalInternal {
  readonly requestId: string
  readonly deviceName: string
  readonly platform: MobileDevicePlatform
  readonly appVersion?: string
  readonly shortCode: string
  readonly remoteIp: string
  readonly createdAt: string
  readonly expiresAtMs: number
  state: 'pending' | 'approved' | 'rejected' | 'consumed'
  approvedToken?: string
  approvedDevice?: StoredDevice
  pickupExpiresAtMs?: number
}

interface WsTicketInternal {
  readonly ticketHash: string
  readonly deviceId: string
  readonly expiresAtMs: number
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function constantTimeHexEqual(leftHex: string, rightHex: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(leftHex) || !/^[a-f0-9]{64}$/.test(rightHex)) return false
  const a = Buffer.from(leftHex, 'hex')
  const b = Buffer.from(rightHex, 'hex')
  return a.length === 32 && b.length === 32 && timingSafeEqual(a, b)
}

function formatFingerprint(hostSecret: string, hostId: string): string {
  const raw = createHash('sha256').update(`${hostSecret}\0${hostId}`, 'utf8').digest('hex').slice(0, 16).toUpperCase()
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`
}

export function isMobileGatewayPersistedEnabled(daemonDirectory: string): boolean {
  const file = join(daemonDirectory, MOBILE_GATEWAY_STATE_FILENAME)
  if (!existsSync(file)) return false
  try {
    const parsed = envelopeSchema.safeParse(JSON.parse(readBounded(file, 2 * 1024 * 1024)))
    return parsed.success && parsed.data.enabled === true
  } catch {
    return false
  }
}

export class MobileGatewayAuthStore {
  private readonly filePath: string
  private state: PersistedState
  private activePairing: ActivePairingInternal | null = null
  private readonly pendingApprovals = new Map<string, PendingApprovalInternal>()
  private readonly wsTickets = new Map<string, WsTicketInternal>()
  private readonly pairAttemptsByIp = new Map<string, number[]>()
  private readonly lastPersistByDevice = new Map<string, number>()

  constructor(
    daemonDirectory: string,
    private readonly assertOwner: () => void,
  ) {
    this.filePath = join(daemonDirectory, MOBILE_GATEWAY_STATE_FILENAME)
    this.state = this.loadOrCreate()
  }

  private defaultState(): PersistedState {
    return {
      version: 1,
      config: { ...MOBILE_GATEWAY_DEFAULT_CONFIG },
      hostId: randomUUID(),
      hostSecret: randomBytes(32).toString('hex'),
      devices: [],
    }
  }

  private loadOrCreate(): PersistedState {
    if (!existsSync(this.filePath)) {
      return this.defaultState()
    }
    try {
      const env = envelopeSchema.parse(JSON.parse(readBounded(this.filePath, 2 * 1024 * 1024)))
      if (!safeStorage.isEncryptionAvailable()) {
        throw new DaemonError('E_UNAVAILABLE', '系统凭据保护不可用，无法读取移动端配对状态。')
      }
      const ciphertext = Buffer.from(env.ciphertext, 'base64')
      try {
        const plain = safeStorage.decryptString(ciphertext)
        return persistedStateSchema.parse(JSON.parse(plain))
      } finally {
        ciphertext.fill(0)
      }
    } catch (error) {
      if (error instanceof DaemonError) throw error
      throw new DaemonError('E_IO', '移动端配对状态文件损坏或无法解密，已保留原文件。')
    }
  }

  private persist(): void {
    this.assertOwner()
    if (!safeStorage.isEncryptionAvailable()) {
      throw new DaemonError('E_UNAVAILABLE', '系统凭据保护不可用，无法安全保存移动端配对状态。')
    }
    const plaintext = JSON.stringify(this.state)
    const encrypted = safeStorage.encryptString(plaintext)
    const envelope = envelopeSchema.parse({
      version: 1,
      enabled: this.state.config.enabled,
      ciphertext: encrypted.toString('base64'),
    })
    writeAtomic(this.filePath, JSON.stringify(envelope))
  }

  get config(): MobileGatewayConfig {
    return { ...this.state.config }
  }

  get hostId(): string {
    return this.state.hostId
  }

  get hostName(): string {
    return getHostDisplayName()
  }

  get hostFingerprint(): string {
    return formatFingerprint(this.state.hostSecret, this.state.hostId)
  }

  updateConfig(patch: MobileGatewayConfigPatch): MobileGatewayConfig {
    this.assertOwner()
    const next: MobileGatewayConfig = { ...this.state.config }
    if (patch.enabled !== undefined) next.enabled = patch.enabled
    if (patch.bindMode !== undefined) next.bindMode = patch.bindMode
    if (patch.port !== undefined) next.port = patch.port
    if (patch.requirePairingApproval !== undefined) next.requirePairingApproval = patch.requirePairingApproval
    if (patch.customEndpointUrl !== undefined) {
      if (patch.customEndpointUrl === null || patch.customEndpointUrl.trim() === '') {
        delete next.customEndpointUrl
      } else {
        const canonical = canonicalCustomEndpoint(patch.customEndpointUrl)
        if (!canonical) {
          throw new DaemonError('E_INVALID_ARG', '自定义远程地址必须是合法的 http:// 或 https:// 地址。')
        }
        next.customEndpointUrl = canonical
      }
    }
    this.state = { ...this.state, config: mobileGatewayConfigSchema.parse(next) }
    if (!next.enabled) {
      this.activePairing = null
      this.pendingApprovals.clear()
      this.wsTickets.clear()
    }
    this.persist()
    return this.config
  }

  pruneExpired(now = Date.now()): void {
    if (this.activePairing && this.activePairing.expiresAtMs <= now) {
      this.activePairing = null
    }
    for (const [id, entry] of this.pendingApprovals) {
      if (entry.state === 'pending' && entry.expiresAtMs <= now) {
        this.pendingApprovals.delete(id)
      } else if (entry.state === 'approved' && (entry.pickupExpiresAtMs ?? 0) <= now) {
        this.pendingApprovals.delete(id)
      } else if ((entry.state === 'rejected' || entry.state === 'consumed') && entry.expiresAtMs + 60_000 <= now) {
        this.pendingApprovals.delete(id)
      }
    }
    for (const [id, ticket] of this.wsTickets) {
      if (ticket.expiresAtMs <= now) this.wsTickets.delete(id)
    }
    for (const [ip, timestamps] of this.pairAttemptsByIp) {
      const fresh = timestamps.filter(ts => now - ts < RATE_LIMIT_WINDOW_MS)
      if (fresh.length === 0) this.pairAttemptsByIp.delete(ip)
      else this.pairAttemptsByIp.set(ip, fresh)
    }
  }

  createPairingSession(endpoints: readonly MobileGatewayEndpoint[]): MobilePairingSession {
    this.assertOwner()
    this.pruneExpired()
    const sessionId = randomUUID()
    const code = randomBytes(24).toString('base64url')
    const shortCode = String(randomInt(100_000, 1_000_000))
    const expiresAtMs = Date.now() + PAIRING_TTL_MS
    const hostFingerprint = this.hostFingerprint
    const { pairUrl, deepLinkUrl } = buildPairingUrls({
      code,
      hostFingerprint,
      hostName: this.hostName,
      endpoints,
    })
    this.activePairing = {
      sessionId,
      code,
      codeHash: sha256Hex(code),
      shortCode,
      shortCodeHash: sha256Hex(shortCode),
      expiresAtMs,
      pairUrl,
      deepLinkUrl,
      hostFingerprint,
      failedAttempts: 0,
    }
    return this.getActivePairingSession()!
  }

  cancelPairingSession(): boolean {
    this.assertOwner()
    const had = this.activePairing !== null
    this.activePairing = null
    return had
  }

  getActivePairingSession(): MobilePairingSession | null {
    this.pruneExpired()
    if (!this.activePairing) return null
    return {
      sessionId: this.activePairing.sessionId,
      code: this.activePairing.code,
      shortCode: this.activePairing.shortCode,
      expiresAt: new Date(this.activePairing.expiresAtMs).toISOString(),
      pairUrl: this.activePairing.pairUrl,
      deepLinkUrl: this.activePairing.deepLinkUrl,
      hostFingerprint: this.activePairing.hostFingerprint,
    }
  }

  listPendingPairingApprovals(): MobilePendingPairingApproval[] {
    this.pruneExpired()
    const result: MobilePendingPairingApproval[] = []
    for (const entry of this.pendingApprovals.values()) {
      if (entry.state !== 'pending') continue
      result.push({
        requestId: entry.requestId,
        deviceName: entry.deviceName,
        platform: entry.platform,
        shortCode: entry.shortCode,
        remoteIp: entry.remoteIp,
        createdAt: entry.createdAt,
        expiresAt: new Date(entry.expiresAtMs).toISOString(),
      })
    }
    return result
  }

  private checkRateLimit(remoteIp: string): boolean {
    const now = Date.now()
    const key = normalizeRemoteIp(remoteIp) || 'unknown'
    const list = (this.pairAttemptsByIp.get(key) ?? []).filter(ts => now - ts < RATE_LIMIT_WINDOW_MS)
    if (list.length >= RATE_LIMIT_MAX_ATTEMPTS) {
      this.pairAttemptsByIp.set(key, list)
      return false
    }
    list.push(now)
    this.pairAttemptsByIp.set(key, list)
    return true
  }

  private mintDevice(input: {
    readonly deviceName: string
    readonly platform: MobileDevicePlatform
    readonly appVersion?: string
    readonly remoteIp: string
  }): { readonly deviceToken: string; readonly stored: StoredDevice } {
    this.assertOwner()
    if (this.state.devices.length >= MAX_PAIRED_DEVICES) {
      throw new DaemonError('E_BUSY', '已配对设备数量达到上限（64 台），请先移除不常用设备。')
    }
    const nowIso = new Date().toISOString()
    const deviceToken = `cmx_${randomBytes(32).toString('base64url')}`
    const stored: StoredDevice = {
      deviceId: randomUUID(),
      name: input.deviceName.trim().slice(0, 120) || 'Mobile Device',
      platform: input.platform,
      ...(input.appVersion ? { appVersion: input.appVersion.slice(0, 64) } : {}),
      tokenHash: sha256Hex(deviceToken),
      createdAt: nowIso,
      lastSeenAt: nowIso,
      ...(input.remoteIp ? { lastIp: normalizeRemoteIp(input.remoteIp).slice(0, 128) } : {}),
    }
    this.state = { ...this.state, devices: [...this.state.devices, stored] }
    this.persist()
    return { deviceToken, stored }
  }

  exchangePairingCode(input: {
    readonly code: string
    readonly deviceName: string
    readonly platform: MobileDevicePlatform
    readonly appVersion?: string
    readonly remoteIp: string
  }):
    | { readonly kind: 'rate_limited' }
    | { readonly kind: 'invalid'; readonly burned: boolean }
    | { readonly kind: 'paired'; readonly deviceToken: string; readonly device: StoredDevice }
    | { readonly kind: 'pending_approval'; readonly requestId: string; readonly shortCode: string; readonly expiresAt: string } {
    this.pruneExpired()
    if (!this.checkRateLimit(input.remoteIp)) {
      return { kind: 'rate_limited' }
    }
    const session = this.activePairing
    if (!session) {
      return { kind: 'invalid', burned: false }
    }
    const suppliedHash = sha256Hex(input.code.trim())
    const matchesFull = constantTimeHexEqual(suppliedHash, session.codeHash)
    const matchesShort = constantTimeHexEqual(suppliedHash, session.shortCodeHash)
    if (!matchesFull && !matchesShort) {
      session.failedAttempts += 1
      const burned = session.failedAttempts >= MAX_FAILED_PAIR_ATTEMPTS
      if (burned) this.activePairing = null
      return { kind: 'invalid', burned }
    }

    // One-time code consumed immediately on match.
    this.activePairing = null

    if (this.state.config.requirePairingApproval) {
      const requestId = randomUUID()
      const verifyCode = String(randomInt(100_000, 1_000_000))
      const nowMs = Date.now()
      const expiresAtMs = nowMs + APPROVAL_TTL_MS
      this.pendingApprovals.set(requestId, {
        requestId,
        deviceName: input.deviceName.trim().slice(0, 120) || 'Mobile Device',
        platform: input.platform,
        ...(input.appVersion ? { appVersion: input.appVersion.slice(0, 64) } : {}),
        shortCode: verifyCode,
        remoteIp: normalizeRemoteIp(input.remoteIp) || 'unknown',
        createdAt: new Date(nowMs).toISOString(),
        expiresAtMs,
        state: 'pending',
      })
      return {
        kind: 'pending_approval',
        requestId,
        shortCode: verifyCode,
        expiresAt: new Date(expiresAtMs).toISOString(),
      }
    }

    const { deviceToken, stored } = this.mintDevice(input)
    return { kind: 'paired', deviceToken, device: stored }
  }

  approvePendingPairing(requestId: string): { readonly approved: boolean; readonly device?: StoredDevice } {
    this.assertOwner()
    this.pruneExpired()
    const entry = this.pendingApprovals.get(requestId)
    if (!entry || entry.state !== 'pending') {
      return { approved: false }
    }
    const { deviceToken, stored } = this.mintDevice({
      deviceName: entry.deviceName,
      platform: entry.platform,
      appVersion: entry.appVersion,
      remoteIp: entry.remoteIp,
    })
    entry.state = 'approved'
    entry.approvedToken = deviceToken
    entry.approvedDevice = stored
    entry.pickupExpiresAtMs = Date.now() + APPROVAL_PICKUP_TTL_MS
    return { approved: true, device: stored }
  }

  rejectPendingPairing(requestId: string): boolean {
    this.assertOwner()
    this.pruneExpired()
    const entry = this.pendingApprovals.get(requestId)
    if (!entry || entry.state !== 'pending') return false
    entry.state = 'rejected'
    return true
  }

  pollPendingPairing(requestId: string):
    | { readonly status: 'pending'; readonly requestId: string; readonly shortCode: string; readonly expiresAt: string }
    | { readonly status: 'approved'; readonly deviceToken: string; readonly device: StoredDevice }
    | { readonly status: 'rejected' | 'expired'; readonly requestId: string } {
    this.pruneExpired()
    const entry = this.pendingApprovals.get(requestId)
    if (!entry) return { status: 'expired', requestId }
    if (entry.state === 'pending') {
      return {
        status: 'pending',
        requestId: entry.requestId,
        shortCode: entry.shortCode,
        expiresAt: new Date(entry.expiresAtMs).toISOString(),
      }
    }
    if (entry.state === 'approved' && entry.approvedToken && entry.approvedDevice) {
      const token = entry.approvedToken
      const device = entry.approvedDevice
      // One-time pickup: scrub token immediately so replays can never retrieve it.
      entry.approvedToken = undefined
      entry.approvedDevice = undefined
      entry.state = 'consumed'
      return { status: 'approved', deviceToken: token, device }
    }
    if (entry.state === 'rejected') {
      return { status: 'rejected', requestId }
    }
    return { status: 'expired', requestId }
  }

  authenticateBearer(authHeader: string | undefined, remoteIp?: string): StoredDevice | null {
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null
    const rawToken = authHeader.slice(7).trim()
    if (!rawToken || rawToken.length < 16 || rawToken.length > 256) return null
    const suppliedHash = sha256Hex(rawToken)
    let matched: StoredDevice | null = null
    for (const device of this.state.devices) {
      if (constantTimeHexEqual(suppliedHash, device.tokenHash)) {
        matched = device
      }
    }
    if (!matched) return null
    const nowMs = Date.now()
    const nextIp = normalizeRemoteIp(remoteIp)
    const lastPersisted = this.lastPersistByDevice.get(matched.deviceId) ?? 0
    if (nowMs - lastPersisted >= LAST_SEEN_PERSIST_INTERVAL_MS || (nextIp && nextIp !== matched.lastIp)) {
      const updated: StoredDevice = {
        ...matched,
        lastSeenAt: new Date(nowMs).toISOString(),
        ...(nextIp ? { lastIp: nextIp.slice(0, 128) } : {}),
      }
      this.state = {
        ...this.state,
        devices: this.state.devices.map(d => d.deviceId === updated.deviceId ? updated : d),
      }
      this.lastPersistByDevice.set(updated.deviceId, nowMs)
      try { this.persist() } catch { /* best-effort metadata update */ }
      return updated
    }
    return matched
  }

  issueWsTicket(deviceId: string): { readonly ticket: string; readonly expiresAt: string } {
    this.pruneExpired()
    if (!this.state.devices.some(d => d.deviceId === deviceId)) {
      throw new DaemonError('E_DENIED', '设备未配对或已被吊销。')
    }
    const ticket = randomBytes(24).toString('base64url')
    const ticketHash = sha256Hex(ticket)
    const expiresAtMs = Date.now() + WS_TICKET_TTL_MS
    this.wsTickets.set(ticketHash, { ticketHash, deviceId, expiresAtMs })
    return { ticket, expiresAt: new Date(expiresAtMs).toISOString() }
  }

  consumeWsTicket(rawTicket: string | null): StoredDevice | null {
    this.pruneExpired()
    if (!rawTicket || rawTicket.length < 16 || rawTicket.length > 256) return null
    const suppliedHash = sha256Hex(rawTicket.trim())
    let matchedKey: string | null = null
    let matchedTicket: WsTicketInternal | null = null
    for (const [key, item] of this.wsTickets) {
      if (constantTimeHexEqual(suppliedHash, item.ticketHash)) {
        matchedKey = key
        matchedTicket = item
      }
    }
    if (!matchedKey || !matchedTicket) return null
    this.wsTickets.delete(matchedKey)
    if (matchedTicket.expiresAtMs <= Date.now()) return null
    return this.state.devices.find(d => d.deviceId === matchedTicket!.deviceId) ?? null
  }

  getDeviceById(deviceId: string): StoredDevice | null {
    return this.state.devices.find(d => d.deviceId === deviceId) ?? null
  }

  toPublicDevice(stored: StoredDevice, activeConnections: number): MobilePairedDevice {
    return {
      deviceId: stored.deviceId,
      name: stored.name,
      platform: stored.platform,
      ...(stored.appVersion ? { appVersion: stored.appVersion } : {}),
      createdAt: stored.createdAt,
      lastSeenAt: stored.lastSeenAt,
      ...(stored.lastIp ? { lastIp: stored.lastIp } : {}),
      online: activeConnections > 0,
      activeConnections,
    }
  }

  listPublicDevices(connectionCountFor: (deviceId: string) => number): MobilePairedDevice[] {
    return this.state.devices.map(device => this.toPublicDevice(device, connectionCountFor(device.deviceId)))
  }

  pairedDeviceCount(): number {
    return this.state.devices.length
  }

  revokeDevice(deviceId: string): boolean {
    this.assertOwner()
    const before = this.state.devices.length
    const next = this.state.devices.filter(d => d.deviceId !== deviceId)
    if (next.length === before) return false
    this.state = { ...this.state, devices: next }
    for (const [key, ticket] of this.wsTickets) {
      if (ticket.deviceId === deviceId) this.wsTickets.delete(key)
    }
    this.lastPersistByDevice.delete(deviceId)
    this.persist()
    return true
  }

  revokeAllDevices(): { readonly revokedCount: number; readonly revokedIds: readonly string[] } {
    this.assertOwner()
    const revokedIds = this.state.devices.map(d => d.deviceId)
    if (revokedIds.length === 0) return { revokedCount: 0, revokedIds: [] }
    this.state = { ...this.state, devices: [] }
    this.wsTickets.clear()
    this.lastPersistByDevice.clear()
    this.persist()
    return { revokedCount: revokedIds.length, revokedIds }
  }
}
