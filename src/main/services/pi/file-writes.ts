import { existsSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import type { PiActivity, PiPermission } from './protocol'

type FileWrite = { path: string; operation: 'add' | 'update' }
type PendingWrite = { name: 'write' | 'edit'; input: string; authorized?: FileWrite }

/** Only the host can bind an SDK completion to a path it actually authorized. */
export class PiFileWrites {
  private readonly pending = new Map<string, PendingWrite | null>()
  private readonly completed = new WeakMap<object, FileWrite>()

  observe(event: Extract<PiActivity, { type: 'tool_call' }>): void {
    const { toolCallId, title } = event
    if (!toolCallId || toolCallId.length > 512) return
    if (event.tag === 'pi_tool_start') {
      const args = event.rawInput
      const path = args && typeof args === 'object' && 'path' in args ? args.path : undefined
      if (this.pending.has(toolCallId)) this.pending.set(toolCallId, null)
      else if (event.status === 'running' && (title === 'write' || title === 'edit') &&
        typeof path === 'string' && path.length <= 8192 && this.pending.size < 256) {
        this.pending.set(toolCallId, { name: title, input: path })
      }
      return
    }
    if (event.tag !== 'pi_tool_end') return
    const write = this.pending.get(toolCallId)
    if (!write) return
    this.pending.set(toolCallId, null)
    if (event.status === 'completed' && title === write.name && write.authorized) {
      this.completed.set(event, write.authorized)
    }
  }

  authorize(request: PiPermission, root: string, [target, physical]: string[]): void {
    const write = this.pending.get(request.toolCallId)
    if (!write) return
    if (write.authorized || request.name !== write.name || request.args.path !== write.input ||
      !target || !physical || relative(target, physical) !== '') {
      this.pending.set(request.toolCallId, null)
      return
    }
    const local = relative(root, target)
    if (!local || isAbsolute(local) || local === '..' || local.startsWith(`..${sep}`)) return
    const path = local.split(sep).join('/')
    if (path.includes('\\') || path.includes('[redacted]')) return
    write.authorized = { path, operation: write.name === 'write' && !existsSync(target) ? 'add' : 'update' }
  }

  forEvent(event: object): FileWrite | undefined { return this.completed.get(event) }
}
