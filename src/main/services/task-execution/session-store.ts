import { readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { taskExecutionSessionSchema, type TaskExecutionSession } from '../../../shared/task-execution-session'
import { fileVersion, readBounded, writeAtomic, writeExclusiveAtomic } from '../../platform/files'
import { profileData, profileDirectory } from '../../platform/storage-paths'

const maxBytes = 64 * 1024 * 1024

function filename(id: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(id) || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(id)) {
    throw new Error('无效的任务执行会话标识')
  }
  return `${id}.json`
}

function revision(file: string): string {
  const current = fileVersion(file)
  if (!current) throw new Error('会话记录已不存在，请重新打开应用核对')
  return current
}

function recover(session: TaskExecutionSession, now: string): TaskExecutionSession {
  if (!['running', 'preparing', 'queued'].includes(session.status)) return session
  return {
    ...session,
    status: 'stopped',
    activeRunId: undefined,
    queueReason: undefined,
    updatedAt: now,
    finishedAt: session.finishedAt ?? now,
    steps: session.steps.map(step => step.status === 'running'
      ? { ...step, status: 'error', finishedAt: now }
      : step),
    error: session.error ?? '应用重启前任务仍在执行或排队，已安全收敛为已停止。',
  }
}

export class TaskSessionStore {
  private readonly sessions = new Map<string, TaskExecutionSession>()
  private readonly revisions = new Map<string, string>()
  private readonly root: string

  constructor(root: string) {
    this.root = root
  }

  private directory(): string {
    return profileDirectory(this.root, profileData(this.root).sessions)
  }

  restore(): { skipped: number } {
    const directory = this.directory()
    const now = new Date().toISOString()
    let skipped = 0
    for (const name of readdirSync(directory)) {
      if (!name.endsWith('.json')) {
        skipped++
        continue
      }
      const file = join(directory, name)
      let session: TaskExecutionSession
      try {
        const original = revision(file)
        const raw = JSON.parse(readBounded(file, maxBytes))
        session = taskExecutionSessionSchema.parse(raw)
        if (name !== filename(session.id) || revision(file) !== original || !isDeepStrictEqual(raw, session)) {
          throw new Error('会话记录的身份、版本或内容已变化')
        }
        this.revisions.set(session.id, original)
      } catch {
        skipped++
        continue
      }
      const recovered = recover(session, now)
      if (recovered === session) this.sessions.set(session.id, session)
      else this.save(recovered)
    }
    if (skipped) process.emitWarning(`保留了 ${skipped} 项无法核实的任务会话记录，已跳过工作树回收`, { code: 'CRUX_SESSION_PRESERVED' })
    return { skipped }
  }

  get(id: string): TaskExecutionSession | undefined {
    return this.sessions.get(id)
  }

  has(id: string): boolean {
    return this.sessions.has(id)
  }

  values() {
    return this.sessions.values()
  }

  private checkedFile(id: string): string {
    const file = join(this.directory(), filename(id))
    const previous = this.revisions.get(id)
    if (previous && revision(file) !== previous) throw new Error('会话记录已被其他写入者修改，请重新打开应用后核对')
    return file
  }

  save(session: TaskExecutionSession): void {
    const file = this.checkedFile(session.id)
    const text = JSON.stringify(session, null, 2)
    if (Buffer.byteLength(text) > maxBytes) throw new Error('会话记录超过 64 MiB，已保留上一版')
    if (this.revisions.has(session.id)) writeAtomic(file, text, { retryWindowsRename: true })
    else writeExclusiveAtomic(file, text)
    this.revisions.set(session.id, revision(file))
    this.sessions.set(session.id, session)
  }

  remove(id: string): void {
    if (!this.sessions.has(id)) return
    unlinkSync(this.checkedFile(id))
    this.revisions.delete(id)
    this.sessions.delete(id)
  }

  assertCurrent(id: string): void {
    if (!this.sessions.has(id)) throw new Error('任务执行会话不存在')
    this.checkedFile(id)
  }
}
