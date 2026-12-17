import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { routeTraceSchema } from '../../../shared/task-route'
import { taskRuntimeGroupRulesSchema } from '../../../shared/task-runtime-group'
import { deliveryRulesSchema } from '../../../shared/task-release'
import { IpcErrorCode } from '../../../shared/ipc-errors'
import { atomicWriteText } from '../local-task/prd'
import { directoryIdentity, hash, pathKey } from '../private-conversations/files'
import { runtimeDirectory } from './lib/persistence'
import { AppRuntimeError } from './types'

const digest = z.string().regex(/^[0-9a-f]{64}$/)
const nodeId = z.string().min(1).max(8192)
const settings = z.strictObject({
  version: z.literal(1), rules: taskRuntimeGroupRulesSchema, templateDigest: digest.optional(),
  delivery: deliveryRulesSchema.optional(),
  bindings: z.array(z.strictObject({ id: nodeId, alias: z.string().max(80), command: digest })).max(200).optional(),
})
export type RuntimeGroupSettings = z.infer<typeof settings>
const step = z.strictObject({
  id: nodeId, runId: z.string().max(100).optional(), referenceId: z.string().uuid().optional(),
  state: z.enum(['starting', 'running', 'ready', 'failed']),
  route: z.strictObject({ evidence: digest, result: z.enum(['confirmed', 'mismatch', 'unknown']), at: z.number(),
    trace: routeTraceSchema.optional() }).optional(),
})
const history = z.strictObject({
  version: z.literal(1), selected: z.array(nodeId).max(200), steps: z.array(step).max(200),
  pinned: settings.optional(),
})
export type RuntimeGroupHistory = z.infer<typeof history>
export type RuntimeGroupStep = z.infer<typeof step>

function read<T>(file: string, schema: z.ZodType<T>, fallback: T): T {
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat) return fallback
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error()
    return schema.parse(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    throw new AppRuntimeError('本机联调记录无法读取，请检查文件和权限。')
  }
}
function write(file: string, data: unknown): void {
  const text = JSON.stringify(data)
  if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new AppRuntimeError('联调规则过多，请缩小范围。', IpcErrorCode.InvalidArg)
  atomicWriteText(file, text)
}

/** Project-scoped preferences, session-scoped receipts. Neither grants process authority. */
export function runtimeGroupStore(projectRoot: string, taskKey: string) {
  const root = join(runtimeDirectory(), 'task-groups')
  const project = hash(JSON.stringify([pathKey(projectRoot), directoryIdentity(projectRoot)]))
  const config = join(root, `rules-${project}.json`)
  const receipts = join(root, `progress-${hash(taskKey)}.json`)
  return {
    project,
    settings: () => read(config, settings, { version: 1, rules: [] }),
    save: (data: RuntimeGroupSettings) => write(config, settings.parse(data)),
    history: () => read(receipts, history, { version: 1, selected: [], steps: [] }),
    record: (data: RuntimeGroupHistory) => write(receipts, history.parse(data)),
  }
}
