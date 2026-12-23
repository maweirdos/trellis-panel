import { createExternalWorkClient } from '@main/services/daemon-client/provider-workspaces'
import { getProjectGeneration, getProjectRoot } from '@main/state'
import type { TaskJiraVersionMismatch } from '@shared/task-adoption'
import type { TaskExecutionExternalRef, TaskExecutionSession } from '@shared/task-execution-session'
import {
  additionalTargetProblem, conflictsWithRelease, launchRepositories, matchingTargets, selectedFixVersion, targetNames, type FixVersion,
} from '@shared/task-launch-branches'
import { inspectRepository } from './worktree-manager'

const ADVISORY_JIRA_TIMEOUT_MS = 2500
const JIRA_VERSION_CACHE_TTL_MS = 5 * 60 * 1000
const JIRA_VERSION_CACHE_MAX = 128

interface CachedJiraVersions {
  readonly at: number
  readonly versions: FixVersion[]
}

const liveJiraVersionsCache = new Map<string, CachedJiraVersions>()
const inflightJiraVersionReads = new Map<string, Promise<FixVersion[] | undefined>>()

function jiraIssueCacheKey(ref: TaskExecutionExternalRef): string {
  return `${ref.connectionId}:${ref.connectionRevision}:${ref.instanceId}:${ref.remoteId}`
}

function readCachedJiraVersions(ref: TaskExecutionExternalRef): FixVersion[] | undefined {
  const key = jiraIssueCacheKey(ref)
  const hit = liveJiraVersionsCache.get(key)
  if (!hit) return undefined
  if (Date.now() - hit.at > JIRA_VERSION_CACHE_TTL_MS) {
    liveJiraVersionsCache.delete(key)
    return undefined
  }
  return hit.versions
}

function writeCachedJiraVersions(ref: TaskExecutionExternalRef, versions: FixVersion[] | undefined): void {
  if (!versions) return
  const key = jiraIssueCacheKey(ref)
  if (liveJiraVersionsCache.size >= JIRA_VERSION_CACHE_MAX && !liveJiraVersionsCache.has(key)) {
    const oldest = liveJiraVersionsCache.keys().next().value
    if (oldest !== undefined) liveJiraVersionsCache.delete(oldest)
  }
  liveJiraVersionsCache.set(key, { at: Date.now(), versions })
}

function fetchLiveJiraVersionsCached(ref: TaskExecutionExternalRef): Promise<FixVersion[] | undefined> {
  const cached = readCachedJiraVersions(ref)
  if (cached) return Promise.resolve(cached)
  const key = jiraIssueCacheKey(ref)
  const existing = inflightJiraVersionReads.get(key)
  if (existing) return existing

  const promise = (async (): Promise<FixVersion[] | undefined> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), ADVISORY_JIRA_TIMEOUT_MS)
    try {
      const client = createExternalWorkClient(
        { root: getProjectRoot, generation: getProjectGeneration },
        controller.signal,
      )
      const result = await client.getItem({
        providerId: 'jira',
        connectionId: ref.connectionId,
        connectionRevision: ref.connectionRevision,
        instanceId: ref.instanceId,
        remoteId: ref.remoteId,
      })
      if (!result.ok) return undefined
      const item = result.data.item
      if (!isSameJiraIssue(ref, item)) return undefined
      const versions = item.ref.fixVersionDetails
      writeCachedJiraVersions(ref, versions)
      return versions
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
      inflightJiraVersionReads.delete(key)
    }
  })()

  inflightJiraVersionReads.set(key, promise)
  return promise
}

async function resolveAdvisoryVersions(
  ref: TaskExecutionExternalRef,
  maxWaitMs: number,
): Promise<FixVersion[] | undefined> {
  const cached = readCachedJiraVersions(ref)
  if (cached) return cached
  const fetchPromise = fetchLiveJiraVersionsCached(ref)
  if (maxWaitMs <= 0) return ref.fixVersionDetails

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const live = await Promise.race([
      fetchPromise,
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), maxWaitMs)
      }),
    ])
    return live ?? ref.fixVersionDetails
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export interface JiraDeliveryTargetCheck {
  readonly targets?: Record<string, string>
  readonly warning?: string
  readonly mismatches: ReadonlyMap<string, TaskJiraVersionMismatch>
}

function formatMismatchSummary(
  repoName: string,
  targetBranch: string,
  jiraVersion: string,
  expectedBranches: readonly string[],
  otherVersion: boolean,
): string {
  if (otherVersion) {
    return `${repoName} 当前目标分支为 ${targetBranch}（属于其他修复版本），与 Jira 修复版本 ${jiraVersion} 不一致。`
  }
  if (expectedBranches.length > 0) {
    return `${repoName} 当前目标分支为 ${targetBranch}，与 Jira 修复版本 ${jiraVersion}（对应分支：${expectedBranches.join(' / ')}）不一致。`
  }
  return `${repoName} 当前目标分支为 ${targetBranch}，与 Jira 修复版本 ${jiraVersion} 不一致。`
}

function buildMismatch(
  repoName: string,
  targetBranch: string,
  jiraVersion: string,
  expectedBranches: string[],
  otherVersion: boolean,
): TaskJiraVersionMismatch {
  return {
    jiraVersion,
    targetBranch,
    ...(expectedBranches.length > 0 ? { expectedBranches } : {}),
    summary: formatMismatchSummary(repoName, targetBranch, jiraVersion, expectedBranches, otherVersion),
  }
}

function activeVersionNames(live: FixVersion[] | undefined): string[] {
  return (live ?? []).filter(item => !item.archived && item.name.trim()).map(item => item.name.trim())
}

function verifiedVersion(
  ref: TaskExecutionExternalRef,
  live: FixVersion[] | undefined,
  versionId?: string,
): { version: FixVersion | null; warning?: string } {
  const previous = ref.fixVersionDetails
  if ((!previous || previous.length === 0) && !ref.selectedFixVersionId && live?.length === 0 && !versionId) {
    return { version: null }
  }
  const liveNames = activeVersionNames(live)
  if (!live?.length || live.some(version => !version.id) || new Set(live.map(version => version.id)).size !== live.length) {
    return {
      version: null,
      warning: !live?.length
        ? 'Jira 原工单当前未设置修复版本。'
        : 'Jira 原工单修复版本信息异常（缺失标识或存在重名）。',
    }
  }
  // A separate delivery must still be bound to the original version ID and name.
  if (ref.additionalFixTargets?.length) {
    const saved = previous?.filter(item => item.id === versionId)
    const current = live.find(item => item.id === versionId)
    if (!versionId || saved?.length !== 1 || !current || current.name !== saved[0].name || current.archived || saved[0].archived) {
      const savedName = saved?.[0]?.name
      return {
        version: current && !current.archived ? current : null,
        warning: savedName
          ? `Jira 修复版本已变化（原为 ${savedName}，当前线上为 ${liveNames.join(' / ') || '无'}）。`
          : `当前交付的 Jira 修复版本已变化（线上为 ${liveNames.join(' / ') || '无'}）。`,
      }
    }
    return { version: current }
  }
  // Single-target sessions also guard against new delivery requirements.
  let changeWarning: string | undefined
  if (previous) {
    const matched = new Set<string>()
    let changed = false
    for (const saved of previous) {
      const candidates = live.filter(version => saved.id ? version.id === saved.id : version.name === saved.name)
      const current = candidates[0]
      if (candidates.length !== 1 || !current?.id || matched.has(current.id) ||
          current.name !== saved.name || Boolean(current.archived) !== Boolean(saved.archived)) {
        changed = true
        break
      }
      matched.add(current.id)
    }
    if (changed) {
      const prevNames = previous.filter(item => !item.archived).map(item => item.name)
      changeWarning = prevNames.length > 0
        ? `Jira 修复版本已从 ${prevNames.join(' / ')} 变更为 ${liveNames.join(' / ') || '无'}。`
        : `Jira 修复版本已变更为 ${liveNames.join(' / ') || '无'}。`
    } else if (matched.size !== live.length) {
      changeWarning = `Jira 修复版本已新增，当前为 ${liveNames.join(' / ')}。`
    }
  }
  const version = versionId
    ? live.find(item => item.id === versionId)
    : live.length === 1 ? live[0] : undefined
  if (!version || version.archived) {
    return {
      version: null,
      warning: changeWarning ?? (liveNames.length > 1
        ? `Jira 工单包含多个修复版本（${liveNames.join(' / ')}），未指定本次交付版本。`
        : 'Jira 原工单修复版本已归档或不可用。'),
    }
  }
  return { version, warning: changeWarning }
}

function historicalBranch(branch?: string): string | undefined {
  const name = branch?.replace(/^refs\/remotes\/[^/]+\//, '')
  return name && name !== 'HEAD' && name !== 'multi-repo' ? name : undefined
}

function isSameJiraIssue(
  ref: TaskExecutionExternalRef,
  item: {
    projectId: string
    projectKey: string
    ref: {
      providerId: string
      remoteId: string
      connectionId: string
      instanceId: string
      connectionRevision?: number
      projectId?: string
      displayKey: string
    }
  },
): boolean {
  return !(
    item.ref.providerId !== 'jira' ||
    item.ref.remoteId !== ref.remoteId ||
    item.ref.connectionId !== ref.connectionId ||
    item.ref.instanceId !== ref.instanceId ||
    item.ref.connectionRevision !== ref.connectionRevision ||
    !item.projectId ||
    (item.ref.projectId && item.ref.projectId !== item.projectId) ||
    (ref.projectId && item.projectId !== ref.projectId) ||
    (!ref.projectId && ref.projectKey && ref.projectKey !== item.projectKey) ||
    (!ref.projectId && !ref.projectKey && ref.displayKey !== item.ref.displayKey)
  )
}

/**
 * 非阻断式读取 Jira 修复版本与各业务仓目标分支的对齐情况，用于本地合回与交付预览展示直观提醒。
 * 优先命中内存缓存，冷缓存最多等待 maxWaitMs（默认 250ms），超时立即回退快照且后台静默预热缓存，绝不拖慢本机预览。
 */
export async function inspectJiraTargetMismatches(
  session: TaskExecutionSession,
  versionId = session.externalRef?.selectedFixVersionId,
  options?: { readonly maxWaitMs?: number },
): Promise<Map<string, TaskJiraVersionMismatch>> {
  const mismatches = new Map<string, TaskJiraVersionMismatch>()
  const ref = session.externalRef
  if (ref?.providerId !== 'jira') return mismatches
  const additional = versionId !== ref.selectedFixVersionId
  const requested = ref.additionalFixTargets?.filter(item => item.versionId === versionId)
  if (additional && requested?.length !== 1) return mismatches

  try {
    const live = await resolveAdvisoryVersions(ref, options?.maxWaitMs ?? 250)
    const activeLive = (live ?? []).filter(ver => !ver.archived && ver.name.trim())
    if (!activeLive.length) return mismatches

    const scopedVersion = versionId ? activeLive.find(ver => ver.id === versionId) : undefined
    const compareVersions = scopedVersion ? [scopedVersion] : activeLive

    const { workspace } = session
    const inspection = await inspectRepository(workspace.repoRoot).catch(() => undefined)
    const repositories = inspection ? launchRepositories(inspection) : []
    const children = (workspace.isolation === 'direct' ? workspace.directMembers : workspace.childWorktrees) ?? []
    const pinned = new Map(Object.entries(additional ? requested?.[0].targetBranches ?? {} : workspace.targetBranches ?? {}))
    const business = children.length ? children : [{ relPath: '.', baseBranch: workspace.baseBranch }]

    for (const record of business) {
      const key = record.relPath
      const target = pinned.get(key) ?? historicalBranch(record.baseBranch)
      if (!target) continue
      const member = repositories.find(repo => repo.relPath === key)
      const repoName = member?.repoName ?? (key === '.' ? workspace.repoName : key)

      if (compareVersions.length === 1) {
        const ver = compareVersions[0]
        const mapped = member ? matchingTargets(member, ver.name) : []
        const otherVersion = Boolean(live?.some(other => other.name !== ver.name && other.name === target))
        const releaseConflict = conflictsWithRelease(target, ver.name)
        const missesMapped = mapped.length > 0 && !mapped.includes(target)
        if (releaseConflict || otherVersion || missesMapped) {
          mismatches.set(key, buildMismatch(repoName, target, ver.name, mapped, otherVersion))
        }
      } else {
        const matchesAny = compareVersions.some(ver => target === ver.name || target === `release/${ver.name}`)
        if (matchesAny) continue
        const expected = member
          ? Array.from(new Set(compareVersions.flatMap(ver => matchingTargets(member, ver.name))))
          : []
        const isReleaseBranch = target.startsWith('release/')
        if (isReleaseBranch || expected.length > 0) {
          const versionLabel = compareVersions.map(ver => ver.name).join(' / ')
          mismatches.set(key, buildMismatch(repoName, target, versionLabel, expected, false))
        }
      }
    }
  } catch {
    // 离线或超时时保持静默，不阻断本机预览与合回
  }
  return mismatches
}

/**
 * 面向远端提交/合入/推送/审核/构建的 Jira 核对：
 * - 工单来源、项目身份、仓库成员变更等真实完整性错误仍严格抛错阻断；
 * - 目标分支与 Jira 修复版本不一致则产出清晰的中文风险提示，交由原生确认弹窗由人显式拍板。
 */
export async function checkJiraDeliveryTargets(
  session: TaskExecutionSession,
  versionId = session.externalRef?.selectedFixVersionId,
  options?: { readonly memberKey?: string; readonly plannedTarget?: string },
): Promise<JiraDeliveryTargetCheck> {
  const mismatches = new Map<string, TaskJiraVersionMismatch>()
  const ref = session.externalRef
  const additional = versionId !== ref?.selectedFixVersionId
  const requested = ref?.additionalFixTargets?.filter(item => item.versionId === versionId)
  if ((versionId && ref?.providerId !== 'jira') || (additional && requested?.length !== 1)) {
    throw new Error('此版本未列入当前任务的修复目标。')
  }
  if (ref?.providerId !== 'jira') return { mismatches }
  const client = createExternalWorkClient(
    { root: getProjectRoot, generation: getProjectGeneration },
    new AbortController().signal,
  )
  const result = await client.getItem({
    providerId: 'jira', connectionId: ref.connectionId, connectionRevision: ref.connectionRevision,
    instanceId: ref.instanceId, remoteId: ref.remoteId,
  })
  if (!result.ok) throw new Error('无法连接 Jira 核对原工单，请检查网络后重试。')
  const item = result.data.item
  if (!isSameJiraIssue(ref, item)) {
    throw new Error('Jira 工单来源或项目已变化，请核对原工单。')
  }
  const live = item.ref.fixVersionDetails
  writeCachedJiraVersions(ref, live)
  const { version, warning: versionWarning } = verifiedVersion(ref, live, versionId)
  const { workspace } = session
  const inspection = await inspectRepository(workspace.repoRoot, { bypassCache: true })
  const children = (workspace.isolation === 'direct' ? workspace.directMembers : workspace.childWorktrees) ?? []
  const repositories = launchRepositories(inspection)
  const additionalProblem = additionalTargetProblem(ref, inspection, workspace.targetBranches ?? {}, versionId)
  const pinned = new Map(Object.entries(additional ? requested?.[0].targetBranches ?? {} : workspace.targetBranches ?? {}))
  const keys = new Set(children.map(child => child.relPath))
  if (keys.size !== children.length || keys.has('.') || !repositories.length ||
      (workspace.repoIdentity && workspace.repoIdentity !== inspection.repoIdentity) ||
      (inspection.childRepos?.length ?? 0) !== children.length ||
      repositories.some(member => member.relPath !== '.' && !keys.has(member.relPath)) ||
      [...pinned.keys()].some(key => key === '.' ? !inspection.isGit : !keys.has(key))) {
    throw new Error('原项目仓库成员已变化，请核对各仓目标。')
  }

  const targets = new Map<string, string>()
  // In a composite project the root has its own target. Jira governs only the business repositories.
  if (children.length && inspection.isGit && !additional) {
    const root = pinned.get('.') ?? historicalBranch(workspace.baseBranch)
    if (root) targets.set('.', root)
  }
  const business = children.length ? children : [{ relPath: '.', baseBranch: workspace.baseBranch }]
  const saved = selectedFixVersion(ref)
  const liveNames = activeVersionNames(live)

  for (const record of business) {
    const key = record.relPath
    const member = repositories.find(repo => repo.relPath === key)
    if (!member || ('repoIdentity' in record && record.repoIdentity !== member.repoIdentity)) {
      throw new Error(`找不到原 Jira 目标仓库 ${key}，请核对原项目。`)
    }
    const chosen = pinned.get(key)
    const start = historicalBranch(record.baseBranch)
    const effectiveTarget = (options?.memberKey === key ? options.plannedTarget : undefined) ?? chosen ?? start

    if (!version) {
      if (effectiveTarget) {
        targets.set(key, effectiveTarget)
        if (liveNames.length > 0) {
          const matchesAny = liveNames.some(name => effectiveTarget === name || effectiveTarget === `release/${name}`)
          if (!matchesAny) {
            const expected = Array.from(new Set(liveNames.flatMap(name => matchingTargets(member, name))))
            if (effectiveTarget.startsWith('release/') || expected.length > 0 || versionWarning) {
              mismatches.set(key, buildMismatch(member.repoName, effectiveTarget, liveNames.join(' / '), expected, false))
            }
          }
        }
      } else if (!versionWarning) {
        mismatches.set(key, {
          jiraVersion: liveNames.join(' / ') || '未指定',
          targetBranch: '未指定',
          summary: `Jira 工单未指定修复版本，且 ${member.repoName} 缺少目标分支。`,
        })
      }
      continue
    }

    const mapped = matchingTargets(member, version.name)
    // Without a version snapshot a new Jira value alone cannot retarget an old task.
    const unique = mapped.length === 1 && (ref.fixVersionDetails || ref.selectedFixVersionId) ? mapped[0] : undefined
    const target = chosen ?? (start && mapped.includes(start) ? start : unique)
    const explicitMapping = chosen && saved && !mapped.length && targetNames(member).includes(chosen)
    const otherVersion = Boolean(ref.fixVersionDetails?.some(ver => ver.name !== version.name && ver.name === target))

    if (effectiveTarget) targets.set(key, effectiveTarget)

    if (!target) {
      mismatches.set(key, {
        jiraVersion: version.name,
        targetBranch: effectiveTarget ?? '未指定',
        ...(mapped.length > 0 ? { expectedBranches: mapped } : {}),
        summary: mapped.length > 1
          ? `${member.repoName} 存在多个匹配 Jira 修复版本 ${version.name} 的分支（${mapped.join(' / ')}），请确认目标分支。`
          : `${member.repoName} 未找到对应 Jira 修复版本 ${version.name} 的目标分支。`,
      })
      continue
    }

    if (otherVersion || (!mapped.includes(target) && !explicitMapping) || conflictsWithRelease(target, version.name) ||
        (!chosen && conflictsWithRelease(start, version.name))) {
      mismatches.set(key, buildMismatch(member.repoName, target, version.name, mapped, otherVersion))
      continue
    }

    if (options?.memberKey === key && options.plannedTarget && options.plannedTarget !== target) {
      mismatches.set(key, {
        jiraVersion: version.name,
        targetBranch: options.plannedTarget,
        expectedBranches: [target],
        summary: `${member.repoName} 当前目标分支为 ${options.plannedTarget}，与 Jira 修复版本 ${version.name}（应为 ${target}）不一致。`,
      })
    }
  }

  const focusedMismatch = options?.memberKey ? mismatches.get(options.memberKey) : undefined
  const warningParts: string[] = []
  if (versionWarning) warningParts.push(versionWarning)
  if (additionalProblem) warningParts.push(additionalProblem)
  if (focusedMismatch) {
    warningParts.push(focusedMismatch.summary)
  } else if (!options?.memberKey) {
    for (const entry of mismatches.values()) warningParts.push(entry.summary)
  }

  return {
    targets: Object.fromEntries(targets),
    ...(warningParts.length > 0 ? { warning: Array.from(new Set(warningParts)).join('\n') } : {}),
    mismatches,
  }
}

/** Re-read the original issue before applying files or publishing a member's changes. */
export async function recheckJiraTargets(
  session: TaskExecutionSession, versionId = session.externalRef?.selectedFixVersionId,
): Promise<Record<string, string> | undefined> {
  const checked = await checkJiraDeliveryTargets(session, versionId)
  if (checked.warning) throw new Error(checked.warning)
  return checked.targets
}
