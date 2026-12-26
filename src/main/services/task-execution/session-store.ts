import { readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { fileVersion, readBounded, writeAtomic, writeExclusiveAtomic } from '@main/platform/files'
import { profileData, profileDirectory } from '@main/platform/storage-paths'
import { isActiveTaskExecutionStatus, taskExecutionSessionSchema, type TaskExecutionSession } from '@shared/task-execution-session'
import { markContextReceiptSettled, markContextReceiptUnverified } from './context-receipt'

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
  if (!isActiveTaskExecutionStatus(session.status)) return session
  const preparingWorkspace = session.status === 'preparing' && !session.brief.contextSnapshot && !session.messages.length
  if (session.threadId || session.turnDelivery || session.stopIntent ||
    (session.status !== 'queued' && !preparingWorkspace && !session.manualStartReady)) {
    const isInitialTurn = session.turnDelivery
      ? session.turnDelivery.kind === 'initial'
      : session.contextReceipt?.firstTurnState !== 'settled'
    const contextReceipt = markContextReceiptUnverified(session.contextReceipt, now, { initialTurn: isInitialTurn })
    return {
      ...session,
      status: session.stopIntent ? 'stopping' : 'reconciling',
      ...(session.turnDelivery && { turnDelivery: { ...session.turnDelivery, continuityLost: true as const } }),
      ...(contextReceipt && { contextReceipt }),
      updatedAt: now,
      finishedAt: undefined,
      error: '正在核对原发送记录、回合和工具状态。',
    }
  }
  const contextReceipt = markContextReceiptSettled(
    session.contextReceipt,
    { status: 'stopped', hasVerifiedChanges: false },
    now,
  )
  return {
    ...session,
    status: 'stopped',
    activeRunId: undefined,
    activeRunStartedAt: undefined,
    queueReason: undefined,
    ...(contextReceipt && { contextReceipt }),
    updatedAt: now,
    finishedAt: session.finishedAt ?? now,
    error: preparingWorkspace ? '上次准备工作区时退出，尚未发送。' : '上次只在本机排队，尚未发送。',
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
      if (recovered === session) {
        this.sessions.set(session.id, session)
        continue
      }
      try {
        this.save(recovered)
      } catch (error) {
        const { code, syscall } = error as NodeJS.ErrnoException
        if (process.platform !== 'win32' || syscall !== 'rename' ||
          (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error
        // Recovery only derives a view of the original intent. The next command
        // still has to persist its own intent against that same file revision.
        this.checkedFile(session.id)
        this.sessions.set(session.id, recovered)
        process.emitWarning('任务会话文件暂时被占用，已按原记录恢复，等待下次保存。', { code: 'CRUX_SESSION_RECOVERY_BUSY' })
      }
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
    // 写侧与 restore() 对齐 Schema 与严格深度等价校验，防止任何不合规字段覆盖磁盘导致重启丢失会话。
    const serialized = JSON.parse(text)
    const validated = taskExecutionSessionSchema.parse(serialized)
    if (!isDeepStrictEqual(serialized, validated)) {
      throw new Error('会话记录包含未声明或格式不合规的字段，已阻止写入以保护历史会话。')
    }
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
