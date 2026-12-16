/**
 * crux 本地协作快照：写事务复制后原子替换 JSON 文件，读取不暴露缓存引用。
 * 损坏文件报错保留；CRUX_STORE_DIR 用于隔离服务回归的存储目录。
 */
import { existsSync, mkdirSync, readFileSync } from 'fs'
import { join, resolve } from 'path'
import { getUserDataPath } from '../../platform/host-env'
import { writeAtomic, writeExclusiveAtomic } from '../../platform/files'
import { cruxSnapshotSchema as snapshotSchema } from '../../../shared/crux-schema'
import { configureCruxDomainStore } from '../../../shared/crux-domain/store'
import type { CruxSnapshot } from '../../../shared/crux'
import { personalMaterialId } from '../../../shared/personal-workflow'
import { buildInitialSnapshot, buildSeedSnapshot } from './seed'
import {
  digestOf, newPersonalStore, personalStoreSchema, verifyPersonalStore, type PersonalWorkspace
} from './personal/storage'

let cache: PersonalWorkspace | null = null
let writing = false
const authorityObservers = new Set<() => void>()
const mutationObservers = new Set<() => void>()

/** Subscribe to committed local authority changes, including explicit resets. */
export function onLocalCruxAuthorityChanged(observer: () => void): () => void {
  authorityObservers.add(observer)
  return () => { authorityObservers.delete(observer) }
}

/** Subscribe to any committed local snapshot mutation (used by desktop automation runtime). */
export function onLocalCruxSnapshotMutated(observer: () => void): () => void {
  mutationObservers.add(observer)
  return () => { mutationObservers.delete(observer) }
}

function authorityFingerprint(snapshot: CruxSnapshot): string {
  const members = snapshot.members.map((member) => [member.id, member.role, [...(member.projectRoles ?? [])].sort()] as const)
    .sort((left, right) => left[0].localeCompare(right[0]))
  const spaces = snapshot.spaces.map((space) => [space.id, space.ownerId ?? null, space.visibility ?? 'public', Boolean(space.archived), [...space.memberIds].sort()] as const)
    .sort((left, right) => left[0].localeCompare(right[0]))
  return JSON.stringify([snapshot.members.find((member) => member.role === 'owner')?.id ?? null, members, spaces])
}

function notifyAuthorityChanged(): void {
  for (const observer of authorityObservers) {
    try { observer() } catch { process.emitWarning('Local collaboration authority notification failed', { code: 'CRUX_AUTHORITY_NOTIFICATION' }) }
  }
}

function notifySnapshotMutated(): void {
  for (const observer of mutationObservers) {
    try { observer() } catch { /* ignore observer error */ }
  }
}

function storeDir(): string {
  const override = process.env.CRUX_STORE_DIR
  if (override) return override
  return join(getUserDataPath(), 'crux')
}

function workspace(): PersonalWorkspace {
  const directory = resolve(storeDir())
  if (cache?.directory === directory) return cache
  const file = join(directory, 'store.json')
  let state: PersonalWorkspace
  if (existsSync(file)) {
    try {
      const bytes = readFileSync(file)
      const original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      const raw: unknown = JSON.parse(original)
      const parsed = snapshotSchema.safeParse(raw)
      if (!parsed.success) throw new Error('快照结构不合法')
      const { personalWorkflows, ...snapshot } = raw as CruxSnapshot & { personalWorkflows?: unknown }
      if (personalWorkflows === undefined) {
        const backup = join(directory, `store.before-personal-${digestOf(bytes)}.json`)
        if (!existsSync(backup)) writeExclusiveAtomic(backup, original)
        if (!readFileSync(backup).equals(bytes)) throw new Error('原快照备份校验失败')
        state = { snapshot, directory, personal: newPersonalStore() }
        persist(state)
      } else {
        const personal = personalStoreSchema.safeParse(personalWorkflows)
        if (!personal.success) throw new Error('本机流程版本无法识别或数据不完整')
        state = { snapshot, directory, personal: personal.data }
        verifyPersonalStore(state)
      }
    } catch (error) {
      const detail = error instanceof Error && !(error instanceof SyntaxError) ? error.message : '文件格式错误'
      throw new Error(`crux 数据读取失败，原文件已保留：${detail}`)
    }
  } else {
    state = { snapshot: buildInitialSnapshot(), directory, personal: newPersonalStore() }
    persist(state)
  }
  cache = state
  return state
}

export function peekSnapshot(): Readonly<CruxSnapshot> {
  return workspace().snapshot
}

/** Private metadata, command receipts and target bindings never enter the renderer's snapshot. */
export function loadPersonalWorkspace(): PersonalWorkspace {
  return structuredClone(workspace())
}

export function loadSnapshot(): CruxSnapshot {
  return structuredClone(peekSnapshot())
}

export function resetDemoSnapshot(): CruxSnapshot {
  if (writing) throw new Error('crux 写事务中不能重置数据')
  const snapshot = buildSeedSnapshot()
  const state = { snapshot, directory: resolve(storeDir()), personal: newPersonalStore() }
  persist(state)
  cache = state
  notifyAuthorityChanged()
  notifySnapshotMutated()
  return structuredClone(snapshot)
}

function persist({ directory, snapshot, personal }: PersonalWorkspace): void {
  if (!existsSync(directory)) mkdirSync(directory, { recursive: true, mode: 0o700 })
  const bundles = new Set(personal.bundles.map(personalMaterialId))
  const tasks = snapshot.tasks.map(task => {
    if (!task.sharedMaterials?.some(item => bundles.has(item.documentId))) return task
    return { ...task, sharedMaterials: task.sharedMaterials.filter(item => !bundles.has(item.documentId)) }
  })
  writeAtomic(join(directory, 'store.json'), JSON.stringify({ ...snapshot, tasks, personalWorkflows: personal }), {
    retryWindowsRename: true
  })
}

/** Copy on write: validation and disk failures cannot change the committed cache. */
export function mutate<T>(fn: (draft: CruxSnapshot) => T): { result: T; snapshot: CruxSnapshot } {
  return mutatePersonalWorkspace(state => fn(state.snapshot))
}

export function mutatePersonalWorkspace<T>(fn: (draft: PersonalWorkspace) => T): { result: T; snapshot: CruxSnapshot } {
  if (writing) throw new Error('crux 不支持嵌套写事务')
  const state = loadPersonalWorkspace()
  const draft = state.snapshot
  const previousAuthority = authorityFingerprint(draft)
  writing = true
  try {
    const result = fn(state)
    if (result instanceof Promise) throw new Error('crux 写事务必须同步完成')
    const validation = snapshotSchema.safeParse(draft)
    if (!validation.success) {
      const issue = validation.error.issues[0]
      throw new Error(`crux 数据校验失败：${issue?.path.join('.') ?? 'snapshot'} ${issue?.message ?? ''}`)
    }
    // Cache owns a separate copy, including from references retained by fn.
    const committed = { snapshot: structuredClone(draft), personal: personalStoreSchema.parse(state.personal), directory: state.directory }
    persist(committed)
    cache = committed
    if (authorityFingerprint(committed.snapshot) !== previousAuthority) notifyAuthorityChanged()
    notifySnapshotMutated()
    return { result, snapshot: draft }
  } finally {
    writing = false
  }
}

export function nextId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
}

export function nowIso(): string {
  return new Date().toISOString()
}

configureCruxDomainStore({ loadSnapshot, peekSnapshot, mutate })
