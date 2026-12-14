import { createHash } from 'node:crypto'
import { appendFileSync, lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { readBounded, writeAtomic } from '../platform/files'
import { profileDirectory, profilePaths, profileRoot, projectRuntimePath } from '../platform/storage-paths'
import { readBinding } from './observability/identity'
import type { ActivityEntry, AnalyticsResult } from '../../shared/contracts/activity'
import type { ProjectSnapshot, TaskInfo } from '../../shared/types'
import { statusLabelShared as statusLabel } from '../../shared/labels-shared'

const MAX_BYTES = 2 * 1024 * 1024

let previous: { scope: string; statuses: Map<string, string> } | undefined

function activityScope(snap: ProjectSnapshot) {
  const paths = profilePaths(profileRoot(app), app.isPackaged ? 'production' : 'development')
  const root = realpathSync.native(snap.meta.root)
  const binding = readBinding(projectRuntimePath(root))
  const identity = [process.platform === 'win32' ? root.toLowerCase() : root, binding?.installationId, binding?.repositoryId, binding?.workspaceId]
  const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
  return { root: paths.root, scope: join(paths.state, 'projects', key) }
}

function append(file: string, entries: ActivityEntry[]): void {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) throw new Error('活动记录文件已被重定向')
  const text = entries.map(entry => JSON.stringify(entry)).join('\n') + '\n'
  if ((stat?.size ?? 0) + Buffer.byteLength(text) <= MAX_BYTES) {
    appendFileSync(file, text, { mode: 0o600 })
    return
  }
  const bytes = Buffer.from((stat ? readBounded(file, MAX_BYTES) : '') + text)
  const start = bytes.indexOf(10, bytes.length - MAX_BYTES)
  writeAtomic(file, bytes.subarray(start + 1).toString('utf8'))
}

/** Diff a fresh snapshot against the previous one and record status transitions. */
export function recordActivity(snap: ProjectSnapshot, changedTasks?: readonly TaskInfo[]): void {
  try {
    const { root, scope } = activityScope(snap)
    const baseline = previous?.scope === scope ? previous.statuses : undefined
    const task = changedTasks?.length === 1 ? changedTasks[0] : undefined
    const incremental = task?.record && baseline?.has(JSON.stringify([task.dirName, task.record.createdAt]))
    const statuses = incremental && baseline ? baseline : new Map<string, string>()
    const changes: ActivityEntry[] = []
    for (const current of incremental && changedTasks ? changedTasks : snap.tasks) {
      if (!current.record) continue
      const status = (current.record.status ?? '').toLowerCase()
      const identity = JSON.stringify([current.dirName, current.record.createdAt])
      const prior = baseline?.get(identity)
      statuses.set(identity, status)
      if (prior !== undefined && prior !== status) {
        changes.push({ ts: Date.now(), dir: current.dirName, title: current.record.title, from: prior || null, to: status })
      }
    }
    if (changes.length) append(join(profileDirectory(root, scope), 'activity.jsonl'), changes)
    previous = { scope, statuses }
  } catch {
    previous = undefined
    process.emitWarning('无法保存当前工程的活动记录', { code: 'ACTIVITY_WRITE_FAILED' })
  }
}

export function resetActivity(): void {
  previous = undefined
}

export function getActivity(snap: ProjectSnapshot, since = 0): ActivityEntry[] {
  try {
    const { root, scope } = activityScope(snap)
    const file = join(profileDirectory(root, scope, false), 'activity.jsonl')
    if (lstatSync(file).nlink !== 1) return []
    const entries: ActivityEntry[] = []
    for (const line of readBounded(file, MAX_BYTES).split('\n')) {
      if (!line.trim()) continue
      try {
        const entry: ActivityEntry = JSON.parse(line)
        if (Number.isSafeInteger(entry.ts) && entry.ts >= since && typeof entry.dir === 'string' &&
          typeof entry.title === 'string' && typeof entry.to === 'string' &&
          (entry.from === null || typeof entry.from === 'string')) entries.push(entry)
      } catch { continue }
    }
    return entries
  } catch {
    return []
  }
}

const DAY = 24 * 3600 * 1000

export function getAnalytics(snap: ProjectSnapshot): AnalyticsResult {
  const log = getActivity(snap).sort((a, b) => a.ts - b.ts)
  const now = Date.now()
  const window14 = now - 14 * DAY

  // daily transition counts (last 14 days)
  const dailyMap = new Map<string, number>()
  for (let i = 13; i >= 0; i--) {
    const d = new Date(now - i * DAY)
    dailyMap.set(d.toISOString().slice(0, 10), 0)
  }
  for (const e of log) {
    if (e.ts < window14) continue
    const d = new Date(e.ts).toISOString().slice(0, 10)
    if (dailyMap.has(d)) dailyMap.set(d, (dailyMap.get(d) ?? 0) + 1)
  }

  // cycle time: created -> completed, per task record
  const memberMap = new Map<string, { total: number; days: number[] }>()
  let cycleSum = 0
  let cycleCount = 0
  for (const t of snap.tasks) {
    const r = t.record
    if (!r) continue
    if (['completed', 'done'].includes((r.status ?? '').toLowerCase()) && r.createdAt && r.completedAt) {
      const created = new Date(r.createdAt).getTime()
      const completed = new Date(r.completedAt).getTime()
      if (!isNaN(created) && !isNaN(completed) && completed >= created) {
        const days = (completed - created) / DAY
        cycleSum += days
        cycleCount += 1
        const who = r.assignee || r.creator || '未分配'
        const m = memberMap.get(who) ?? { total: 0, days: [] }
        m.days.push(days)
        m.total += 1
        memberMap.set(who, m)
      }
    }
  }

  // aging: in-flight tasks with no file activity for > 3 days
  const aging = snap.tasks
    .filter(
      (t) =>
        t.record &&
        ['in_progress', 'review', 'planning'].includes((t.record.status ?? '').toLowerCase()) &&
        t.updatedAt &&
        now - t.updatedAt > 3 * DAY
    )
    .map((t) => ({
      dirName: t.dirName,
      title: t.record?.title ?? t.dirName,
      status: statusLabel(t.record?.status),
      days: Math.floor((now - t.updatedAt) / DAY),
      assignee: t.record?.assignee || t.record?.creator || '未分配'
    }))
    .sort((a, b) => b.days - a.days)
    .slice(0, 10)

  return {
    totalTransitions: log.length,
    avgCycleDays: cycleCount ? Math.round((cycleSum / cycleCount) * 10) / 10 : null,
    aging,
    daily: [...dailyMap.entries()].map(([date, count]) => ({ date, count })),
    memberCycle: [...memberMap.entries()]
      .map(([name, m]) => ({
        name,
        completed: m.total,
        avgDays: m.days.length ? Math.round((m.days.reduce((a, b) => a + b, 0) / m.days.length) * 10) / 10 : null
      }))
      .sort((a, b) => (a.avgDays ?? 999) - (b.avgDays ?? 999)),
    recent: log.slice(-12).reverse()
  }
}
