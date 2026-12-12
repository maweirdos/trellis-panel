import { join } from 'node:path'
import { z } from 'zod'
import { extensionIdPattern } from '../../shared/contracts/extension-id.ts'
import { pluginFailure, type PluginReply } from '../../shared/contracts/plugin.mts'
import { daemonErrorCodeSchema } from '../../shared/daemon/envelope.ts'
import { capabilityForDaemonMethod, type DaemonCapabilityId } from '../../shared/daemon/method-manifest.ts'
import { DaemonError } from './errors.ts'
import { fileVersion, readBounded, writeAtomic } from './files.ts'
import { profileDirectory, profilePaths, type ProfileMode } from './storage-paths.ts'

const measure = z.number().int().nonnegative().safe()
const fault = z.enum([...pluginFailure.options, 'activation', 'dispatch', 'cleanup'])
function methodOwner(method: string): DaemonCapabilityId | null {
  return method === 'integration.execute' ? 'integrations' : capabilityForDaemonMethod(method)
}

const rowSchema = z.object({
  kind: z.enum(['capability', 'plugin']),
  id: z.string().regex(extensionIdPattern),
  activations: measure,
  activationMs: measure.optional(),
  calls: measure,
  rejected: measure,
  lastRejection: z.enum(['busy', 'cancelled']).optional(),
  active: measure,
  maxActive: measure,
  lastMs: measure.optional(),
  peakRssBytes: measure.optional(),
  failures: measure,
  lastFailure: fault.optional(),
  failedMethod: z.string().optional(),
  failureCode: daemonErrorCodeSchema.optional(),
  failedAt: measure.optional(),
  lastExit: z.union([pluginFailure, z.literal('ok')]).optional()
}).strict().refine(row => row.failedMethod === undefined ||
  (row.kind === 'capability' && row.lastFailure === 'dispatch' && methodOwner(row.failedMethod) === row.id))
type Metric = z.infer<typeof rowSchema>
const maxRows = 32
export const extensionMetricsFile = 'extensions.json'
export const extensionSnapshot = z.object({
  version: z.literal(1), startedAt: measure, sampledAt: measure,
  entries: z.array(rowSchema).max(maxRows)
}).strict()

export class ExtensionMetrics {
  private readonly startedAt = Date.now()
  private readonly rows = new Map<string, Metric>()
  private timer?: NodeJS.Timeout
  private stamp?: string
  private disabled = false

  constructor(privateRoot: string, mode: ProfileMode, assertOwner: () => void) {
    this.persist = () => {
      assertOwner()
      const directory = profileDirectory(privateRoot, profilePaths(privateRoot, mode).logs)
      const file = join(directory, extensionMetricsFile)
      const stamp = fileVersion(file)
      if (this.stamp && stamp !== this.stamp) throw new Error('Extension metrics owner changed')
      if (!this.stamp && stamp) extensionSnapshot.parse(JSON.parse(readBounded(file, 32768)))
      const snapshot = extensionSnapshot.parse({ version: 1, startedAt: this.startedAt, sampledAt: Date.now(), entries: [...this.rows.values()] })
      writeAtomic(file, JSON.stringify(snapshot))
      this.stamp = fileVersion(file)
    }
  }

  private readonly persist: () => void

  private row(kind: Metric['kind'], id: string): Metric {
    const key = `${kind}/${id}`
    const current = this.rows.get(key)
    if (current) return current
    const row = { kind, id, activations: 0, calls: 0, rejected: 0, active: 0, maxActive: 0, failures: 0 }
    if (this.rows.size === maxRows) {
      const oldest = [...this.rows].find(([, entry]) => entry.kind === 'plugin' && !entry.active)
      if (!oldest) return row
      this.rows.delete(oldest[0])
    }
    this.rows.set(key, row)
    return row
  }

  private failed(row: Metric, code: z.infer<typeof fault>, error?: unknown, method?: string): void {
    row.failures++
    row.failedAt = Date.now()
    row.lastFailure = code
    row.failedMethod = method && methodOwner(method) === row.id ? method : undefined
    row.failureCode = error instanceof DaemonError ? daemonErrorCodeSchema.safeParse(error.code).data
      : error instanceof z.ZodError ? 'E_INVALID_ARG' : undefined
  }

  private schedule(): void {
    if (!this.disabled) this.timer ??= setTimeout(() => this.flush(), 1000).unref()
  }

  flush(): void {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = undefined
    try { this.persist() }
    catch {
      this.disabled = true
      process.emitWarning('Extension metrics unavailable.', { code: 'CRUX_EXTENSION_METRICS' })
    }
  }

  async lifecycle<Value>(id: string, phase: 'activation' | 'cleanup', action: () => Promise<Value>): Promise<Value> {
    const row = this.row('capability', id)
    const start = performance.now()
    try { return await action() }
    catch (error) { this.failed(row, phase, error); throw error }
    finally {
      if (phase === 'activation') {
        row.activations++
        row.activationMs = Math.round(performance.now() - start)
      }
      this.schedule()
    }
  }

  private async measure<Value>(row: Metric, action: () => Promise<Value>, method?: string): Promise<Value> {
    const start = performance.now()
    row.calls++
    row.maxActive = Math.max(row.maxActive, ++row.active)
    this.schedule()
    try { return await action() }
    catch (error) { this.failed(row, 'dispatch', error, method); throw error }
    finally {
      row.active--
      row.lastMs = Math.round(performance.now() - start)
      this.schedule()
    }
  }

  call<Value>(id: DaemonCapabilityId, method: string, action: () => Promise<Value>): Promise<Value> {
    return this.measure(this.row('capability', id), action, method)
  }

  async rejectPlugin(id: string, code: 'busy' | 'cancelled'): Promise<PluginReply> {
    const row = this.row('plugin', id)
    row.rejected++
    row.lastRejection = code
    this.schedule()
    return { ok: false, code }
  }

  async plugin(id: string, action: () => Promise<PluginReply>): Promise<PluginReply> {
    const row = this.row('plugin', id)
    return this.measure(row, async () => {
      const result = await action()
      row.lastExit = result.ok ? 'ok' : result.code
      if (result.ok) {
        row.activations++
        row.activationMs = result.activationMs
        row.peakRssBytes = Math.max(row.peakRssBytes ?? 0, result.peakRssBytes)
      } else this.failed(row, result.code)
      return result
    })
  }
}
