import { z } from 'zod'

export const TERMINAL_DEFAULT_COLS = 100
export const TERMINAL_DEFAULT_ROWS = 28
export const TERMINAL_MIN_COLS = 2
export const TERMINAL_MAX_COLS = 500
export const TERMINAL_MIN_ROWS = 2
export const TERMINAL_MAX_ROWS = 200
export const TERMINAL_MAX_SESSIONS = 24
export const TERMINAL_IDLE_RECLAIM_MS = 15 * 60 * 1_000
export const TERMINAL_IDLE_SWEEP_INTERVAL_MS = 60 * 1_000
export const TERMINAL_WRITE_MAX_CHARS = 262_144
export const TERMINAL_HIGH_WATERMARK_BYTES = 262_144
export const TERMINAL_LOW_WATERMARK_BYTES = 65_536
export const TERMINAL_REPLAY_MAX_BYTES = 524_288
export const TERMINAL_REPLAY_PRESSURE_BYTES = 131_072

/**
 * Matches automated terminal-emulator protocol replies emitted by xterm.js on startup
 * (CPR cursor reports, DA1/2/3 device attributes, DSR/DEC mode reports, OSC color queries,
 * focus reports, window size reports) so they are never misclassified as user keyboard activity.
 */
const AUTOMATED_TERMINAL_REPLY_RE =
  /^(?:\x1b\[\d+;\d+R|\x1b\[[?>=]?[\d;]*c|\x1b\[\??\d+(?:;\d+)*\$y|\x1b\[[03]n|\x1b\](?:10|11|12);[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[IO]|\x1b\[[1248];\d+;\d+t)+$/u

export function isAutomatedTerminalInput(data: string): boolean {
  return data.length > 0 && AUTOMATED_TERMINAL_REPLY_RE.test(data)
}

export const terminalShellKindSchema = z.enum(['pwsh', 'powershell', 'cmd', 'git-bash', 'wsl', 'custom'])
export type TerminalShellKind = z.infer<typeof terminalShellKindSchema>

export const terminalSessionStatusSchema = z.enum(['starting', 'running', 'closing', 'exited', 'error'])
export type TerminalSessionStatus = z.infer<typeof terminalSessionStatusSchema>

export const terminalBackendKindSchema = z.enum(['node-pty', 'crux-pty'])
export type TerminalBackendKind = z.infer<typeof terminalBackendKindSchema>

export const terminalSessionIdSchema = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/u)

const safePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes('\0'), '路径包含非法空字节')

export interface TerminalShellProfile {
  readonly id: string
  readonly name: string
  readonly kind: TerminalShellKind
  readonly executable: string
  readonly args: readonly string[]
  readonly isDefault: boolean
  readonly iconHint?: string
}

export interface TerminalSessionInfo {
  readonly sessionId: string
  readonly profileId: string
  readonly profileName: string
  readonly shellKind: TerminalShellKind
  readonly cwd: string
  readonly initialCwd: string
  readonly title: string
  readonly status: TerminalSessionStatus
  readonly generation: number
  readonly pid: number | null
  readonly cols: number
  readonly rows: number
  readonly createdAt: string
  readonly exitedAt?: string
  readonly exitCode?: number | null
  readonly signal?: number | null
  readonly error?: string
  readonly worktreeSessionId?: string
  readonly source?: string
  readonly backend: TerminalBackendKind
}

export const terminalGetProfilesInputSchema = z.strictObject({
  refresh: z.boolean().optional(),
}).optional()

export const terminalCreateInputSchema = z.strictObject({
  cwd: safePathSchema.optional(),
  profileId: z.string().min(1).max(128).optional(),
  cols: z.number().int().min(TERMINAL_MIN_COLS).max(TERMINAL_MAX_COLS).optional(),
  rows: z.number().int().min(TERMINAL_MIN_ROWS).max(TERMINAL_MAX_ROWS).optional(),
  title: z.string().min(1).max(200).optional(),
  worktreeSessionId: z.string().min(1).max(128).optional(),
  source: z.string().min(1).max(64).optional(),
})
export type TerminalCreateInput = z.infer<typeof terminalCreateInputSchema>

export const terminalAttachInputSchema = z.strictObject({
  sessionId: terminalSessionIdSchema,
  attachRevision: z.number().int().nonnegative().safe().optional(),
})
export type TerminalAttachInput = z.infer<typeof terminalAttachInputSchema>

export interface TerminalAttachSnapshot {
  readonly session: TerminalSessionInfo
  readonly snapshot: string
  readonly seq: number
  readonly attachRevision: number
  readonly truncated: boolean
}

export const terminalDetachInputSchema = z.strictObject({
  sessionId: terminalSessionIdSchema,
  attachRevision: z.number().int().nonnegative().safe().optional(),
})
export type TerminalDetachInput = z.infer<typeof terminalDetachInputSchema>

export const terminalWriteInputSchema = z.strictObject({
  sessionId: terminalSessionIdSchema,
  data: z.string().max(TERMINAL_WRITE_MAX_CHARS),
})
export type TerminalWriteInput = z.infer<typeof terminalWriteInputSchema>

export const terminalAckInputSchema = z.strictObject({
  sessionId: terminalSessionIdSchema,
  bytes: z.number().int().nonnegative().max(16 * 1024 * 1024),
})
export type TerminalAckInput = z.infer<typeof terminalAckInputSchema>

export const terminalResizeInputSchema = z.strictObject({
  sessionId: terminalSessionIdSchema,
  cols: z.number().int().min(TERMINAL_MIN_COLS).max(TERMINAL_MAX_COLS),
  rows: z.number().int().min(TERMINAL_MIN_ROWS).max(TERMINAL_MAX_ROWS),
})
export type TerminalResizeInput = z.infer<typeof terminalResizeInputSchema>

export const terminalRestartInputSchema = z.strictObject({
  sessionId: terminalSessionIdSchema,
  cwd: safePathSchema.optional(),
  profileId: z.string().min(1).max(128).optional(),
  cols: z.number().int().min(TERMINAL_MIN_COLS).max(TERMINAL_MAX_COLS).optional(),
  rows: z.number().int().min(TERMINAL_MIN_ROWS).max(TERMINAL_MAX_ROWS).optional(),
})
export type TerminalRestartInput = z.infer<typeof terminalRestartInputSchema>

export const terminalOpenExternalInputSchema = z.strictObject({
  cwd: safePathSchema,
})
export type TerminalOpenExternalInput = z.infer<typeof terminalOpenExternalInputSchema>

export interface TerminalDataEvent {
  readonly sessionId: string
  readonly data: string
  readonly seq: number
  readonly byteLength: number
  readonly attachRevision?: number
}

export type TerminalExitReason = 'exited' | 'killed' | 'idle-reclaimed'

export interface TerminalExitEvent {
  readonly sessionId: string
  readonly exitCode: number | null
  readonly signal: number | null
  readonly exitedAt: string
  readonly reason?: TerminalExitReason
}

export interface TerminalStateEvent {
  readonly sessionId: string
  readonly status: TerminalSessionStatus
  readonly session: TerminalSessionInfo
  readonly error?: string
}

export interface TerminalTitleEvent {
  readonly sessionId: string
  readonly title: string
}

export type TerminalResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code?: string; readonly error: string }

export interface TerminalApi {
  getProfiles: (input?: { readonly refresh?: boolean }) => Promise<TerminalResult<readonly TerminalShellProfile[]>>
  create: (input?: TerminalCreateInput) => Promise<TerminalResult<TerminalSessionInfo>>
  list: () => Promise<TerminalResult<readonly TerminalSessionInfo[]>>
  attach: (input: TerminalAttachInput) => Promise<TerminalResult<TerminalAttachSnapshot>>
  detach: (input: TerminalDetachInput) => Promise<TerminalResult<{ readonly detached: boolean }>>
  write: (input: TerminalWriteInput) => Promise<TerminalResult<{ readonly written: number }>>
  ack: (input: TerminalAckInput) => Promise<TerminalResult<{ readonly paused: boolean }>>
  resize: (input: TerminalResizeInput) => Promise<TerminalResult<{ readonly cols: number; readonly rows: number }>>
  clearScrollback: (sessionId: string) => Promise<TerminalResult<{ readonly cleared: boolean }>>
  kill: (sessionId: string) => Promise<TerminalResult<{ readonly killed: boolean }>>
  restart: (input: TerminalRestartInput) => Promise<TerminalResult<TerminalSessionInfo>>
  openExternal: (input: TerminalOpenExternalInput) => Promise<TerminalResult<{ readonly opened: boolean }>>
  onData: (listener: (event: TerminalDataEvent) => void) => () => void
  onExit: (listener: (event: TerminalExitEvent) => void) => () => void
  onState: (listener: (event: TerminalStateEvent) => void) => () => void
  onTitle: (listener: (event: TerminalTitleEvent) => void) => () => void
}
