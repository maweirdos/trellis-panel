import { realpathSync } from 'node:fs'
import { join, isAbsolute, relative, resolve } from 'node:path'
import { TaskConversationError } from '@main/services/task-conversations/types'
import { scanKnownTaskDirs, taskRefFor, type KnownTaskDir } from '@main/services/task-identity'
import { inside, ordinaryPath } from './paths'

export type TaskOwner = { key: string; taskRef: string; projectTaskId: string | null; currentDir: string; priorDirs: string[] }
export function knownTasks(root: string): KnownTaskDir[] {
  return scanKnownTaskDirs(root).filter(task => {
    try { return inside(root, realpathSync(join(root, task.dir))) } catch { return false }
  })
}
/** Public taskDir accepts exact active dirName or exact repository-relative archive path. */
export function resolveTask(root: string, taskDir: string, known: KnownTaskDir[]): KnownTaskDir {
  if (!taskDir || isAbsolute(taskDir) || /[\\\x00-\x1f]/.test(taskDir) || taskDir.split('/').some(part => part === '.' || part === '..' || !part)) {
    throw new TaskConversationError('E_INVALID_ARG', '任务目录无效')
  }
  const dir = taskDir.startsWith('.trellis/tasks/') ? taskDir : `.trellis/tasks/${taskDir}`
  const task = known.find(item => item.dir === dir)
  if (!task || !inside(root, realpathSync(join(root, task.dir)))) throw new TaskConversationError('E_NOT_FOUND', '任务目录不存在')
  return task
}
export function displayTaskDir(dir: string): string { return dir.replace(/^\.trellis\/tasks\//, '') }
/** Internal native metadata compatibility only; the public resolver stays strict. */
export function nativeTaskDir(root: string, value: string): string | null {
  if (!value || value.length > 4096 || /[\x00-\x1f]/.test(value)) return null
  let normalized = ordinaryPath(value).replace(/\\/g, '/').replace(/\/$/, '')
  if (isAbsolute(normalized)) {
    if (!inside(root, normalized)) return null
    normalized = relative(root, resolve(normalized)).replace(/\\/g, '/')
  } else {
    normalized = normalized.replace(/^\.\//, '')
    if (normalized.startsWith('tasks/')) normalized = `.trellis/${normalized}`
    else if (!normalized.startsWith('.trellis/')) normalized = `.trellis/tasks/${normalized}`
  }
  if (normalized.split('/').some(part => !part || part === '.' || part === '..')) return null
  return /^\.trellis\/tasks\/(?:[^/]+|archive\/\d{4}-\d{2}\/[^/]+)$/.test(normalized) && normalized !== '.trellis/tasks/archive' ? normalized : null
}
export function sameTask(owner: TaskOwner, task: KnownTaskDir): boolean {
  return owner.currentDir === task.dir && owner.taskRef === taskRefFor(task.projectTaskId, task.dir)
}
/** Match only a missing original and one unique ID target; duplicate copies never merge. */
export function aliasTarget(owner: TaskOwner, owners: TaskOwner[], known: KnownTaskDir[]): KnownTaskDir | undefined {
  if (known.some(task => task.dir === owner.currentDir) || owner.projectTaskId === null) return undefined
  const matches = known.filter(task => task.projectTaskId === owner.projectTaskId)
  const historical = owners.filter(item => item.projectTaskId === owner.projectTaskId)
  return matches.length === 1 && historical.length === 1 ? matches[0] : undefined
}
