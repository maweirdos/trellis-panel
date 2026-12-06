/** Pure browser-safe rule tree clustering, filtering, and overlap detection helpers. */
import type { GovernancePackage, GovernanceSettings } from './team-governance'

export const RULE_TREE_AUTO_GROUP_THRESHOLD = 25
export const RULE_TREE_MANUAL_TOGGLE_THRESHOLD = 6

export type RuleTreeItemMeta = {
  id: string
  title: string
  settings: GovernanceSettings
  required?: boolean
  priority?: number
}

export type RuleTreeModuleGroup<T> = {
  moduleKey: string
  moduleLabel: string
  items: T[]
}

export type RuleTreeRepoGroup<T> = {
  repoKey: string
  repoLabel: string
  totalCount: number
  modules: RuleTreeModuleGroup<T>[]
}

export type RuleTreeResult<T> = {
  repos: RuleTreeRepoGroup<T>[]
  totalCount: number
  shouldAutoGroup: boolean
  canToggleGroup: boolean
}

export type RuleOverlapHint = {
  kind: 'conflict-key' | 'similar-scope'
  peerIds: string[]
  reason: string
}

const BOILERPLATE_PREFIXES = [
  'src/main/java/',
  'src/main/resources/',
  'src/renderer/src/',
  'src/main/services/',
  'src/main/',
  'src/shared/',
  'src/preload/',
  'packages/',
  'apps/',
  'src/',
]

const DOMAIN_TLDS = new Set(['com', 'org', 'net', 'io', 'cn', 'edu', 'gov'])

function stripBoilerplatePrefix(pathValue: string): string {
  for (const prefix of BOILERPLATE_PREFIXES) {
    if (pathValue.startsWith(prefix)) return pathValue.slice(prefix.length)
  }
  return pathValue
}

function normalizePathPatternToSegments(raw: string): string[] {
  let clean = raw.trim().replaceAll('\\', '/').replace(/^\.\//, '')
  clean = clean.replace(/\/\*\*$/u, '').replace(/\/\*$/u, '').replace(/\/+$/u, '')
  if (!clean || clean === '**' || clean === '*') return []
  const segments = clean.split('/').filter(Boolean)
  const last = segments.at(-1)
  if (last && /\.[A-Za-z0-9]{1,8}$/u.test(last) && segments.length > 1) {
    segments.pop()
  }
  const stripped = stripBoilerplatePrefix(segments.join('/'))
  return stripped.split('/').filter(part => part && part !== '*' && part !== '**')
}

/** Extracts a concise directory/module label for a rule from its path globs. */
export function extractRuleModuleLabel(paths: readonly string[]): string {
  for (const raw of paths) {
    const parts = normalizePathPatternToSegments(raw)
    if (!parts.length) continue
    const takeCount = DOMAIN_TLDS.has(parts[0].toLowerCase()) && parts.length >= 3 ? 3 : 2
    return parts.slice(0, takeCount).join('/')
  }
  return '未限定目录'
}

export function deriveRuleTreeBucket(settings: GovernanceSettings): {
  repoKey: string
  repoLabel: string
  moduleKey: string
  moduleLabel: string
} {
  if (settings.kind === 'workflow-template') {
    return { repoKey: '__workflow__', repoLabel: '流程模板', moduleKey: '流程模板', moduleLabel: '流程模板' }
  }
  const repos = settings.applicability.repos ?? []
  const repoKey = repos.length === 1 ? repos[0] : repos.length > 1 ? '__multi_repo__' : '__all_repos__'
  const repoLabel = repos.length === 1 ? repos[0] : repos.length > 1 ? '多仓库通用' : '空间通用'

  const explicitModule = settings.applicability.modules[0]?.trim()
  if (explicitModule) {
    return { repoKey, repoLabel, moduleKey: explicitModule, moduleLabel: explicitModule }
  }
  const dirModule = extractRuleModuleLabel(settings.applicability.paths)
  if (dirModule !== '未限定目录') {
    return { repoKey, repoLabel, moduleKey: `dir:${dirModule}`, moduleLabel: dirModule }
  }
  const firstAction = settings.applicability.actions?.[0]?.trim()
  if (firstAction) {
    const label = `动作 · ${firstAction}`
    return { repoKey, repoLabel, moduleKey: `act:${firstAction}`, moduleLabel: label }
  }
  return { repoKey, repoLabel, moduleKey: '__general__', moduleLabel: '通用模块' }
}

/** Filters rule/template items by title, summary, repos, modules, paths, actions, exclusions, and conflictKey. */
export function filterRuleItems<T>(
  items: readonly T[],
  query: string,
  getSearchable: (item: T) => { title: string; summary?: string; settings?: GovernanceSettings }
): T[] {
  const normalized = query.normalize('NFKC').trim().toLowerCase()
  if (!normalized) return [...items]
  const tokens = normalized.split(/\s+/).filter(Boolean)
  return items.filter(item => {
    const info = getSearchable(item)
    const parts = [info.title, info.summary ?? '']
    if (info.settings?.kind === 'rule') {
      const a = info.settings.applicability
      parts.push(
        info.settings.conflictKey,
        ...(a.repos ?? []),
        ...a.modules,
        ...a.paths,
        ...(a.actions ?? []),
        ...(a.exclusions ?? []),
      )
    }
    const haystack = parts.join(' ').normalize('NFKC').toLowerCase()
    return tokens.every(token => haystack.includes(token))
  })
}

function titleBigrams(title: string): { cleanLength: number; grams: Set<string> } {
  const clean = title.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, '')
  const grams = new Set<string>()
  if (clean.length <= 1) {
    if (clean) grams.add(clean)
    return { cleanLength: clean.length, grams }
  }
  for (let i = 0; i < clean.length - 1; i++) grams.add(clean.slice(i, i + 2))
  return { cleanLength: clean.length, grams }
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0
  let intersection = 0
  for (const gram of a) if (b.has(gram)) intersection++
  const union = a.size + b.size - intersection
  return union > 0 ? intersection / union : 0
}

function actionsCompatible(a: readonly string[], b: readonly string[]): boolean {
  if (!a.length || !b.length) return true
  const setA = new Set(a.map(item => item.normalize('NFKC').trim().toLowerCase()))
  return b.some(item => setA.has(item.normalize('NFKC').trim().toLowerCase()))
}

function addOverlapHint(
  map: Map<string, RuleOverlapHint>,
  id: string,
  kind: RuleOverlapHint['kind'],
  peerId: string,
  reason: string
): void {
  const existing = map.get(id)
  if (!existing) {
    map.set(id, { kind, peerIds: [peerId], reason })
    return
  }
  if (!existing.peerIds.includes(peerId)) existing.peerIds.push(peerId)
  if (kind === 'conflict-key' && existing.kind !== 'conflict-key') {
    existing.kind = 'conflict-key'
    existing.reason = reason
  }
}

/** Detects rules sharing a conflictKey or having high title similarity within the exact same scope bucket. */
export function detectRuleOverlaps(items: readonly GovernancePackage[]): Map<string, RuleOverlapHint> {
  const hints = new Map<string, RuleOverlapHint>()
  const activeRules = items.filter(pkg => pkg.status !== 'disabled' && pkg.draft.settings.kind === 'rule')

  const byConflictKey = new Map<string, GovernancePackage[]>()
  const byBucket = new Map<string, Array<{ pkg: GovernancePackage; cleanLength: number; grams: Set<string>; actions: string[] }>>()

  for (const pkg of activeRules) {
    const settings = pkg.draft.settings
    if (settings.kind !== 'rule') continue
    const conflictKey = settings.conflictKey.trim()
    if (conflictKey) {
      const group = byConflictKey.get(conflictKey) ?? []
      group.push(pkg)
      byConflictKey.set(conflictKey, group)
    }
    const bucket = deriveRuleTreeBucket(settings)
    const key = `${bucket.repoKey}\0${bucket.moduleKey}`
    const entries = byBucket.get(key) ?? []
    const sig = titleBigrams(pkg.draft.title)
    entries.push({ pkg, cleanLength: sig.cleanLength, grams: sig.grams, actions: settings.applicability.actions ?? [] })
    byBucket.set(key, entries)
  }

  for (const [conflictKey, group] of byConflictKey) {
    if (group.length < 2) continue
    for (const item of group) {
      for (const peer of group) {
        if (peer.packageId !== item.packageId) {
          addOverlapHint(hints, item.packageId, 'conflict-key', peer.packageId, `同冲突键「${conflictKey}」`)
        }
      }
    }
  }

  for (const entries of byBucket.values()) {
    if (entries.length < 2) continue
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const a = entries[i], b = entries[j]
        if (a.cleanLength < 8 || b.cleanLength < 8) continue
        if (!actionsCompatible(a.actions, b.actions)) continue
        if (jaccard(a.grams, b.grams) < 0.62) continue
        addOverlapHint(hints, a.pkg.packageId, 'similar-scope', b.pkg.packageId, `作用域及标题与「${b.pkg.draft.title}」高度相似`)
        addOverlapHint(hints, b.pkg.packageId, 'similar-scope', a.pkg.packageId, `作用域及标题与「${a.pkg.draft.title}」高度相似`)
      }
    }
  }

  return hints
}

function repoSortOrder(repoKey: string): number {
  if (repoKey === '__all_repos__') return 0
  if (repoKey === '__multi_repo__') return 1
  if (repoKey === '__workflow__') return 3
  return 2
}

/** Builds a deterministic 2-level tree (Repo -> Module -> Rules) for large rule libraries. */
export function buildRuleTree<T>(
  items: readonly T[],
  getMeta: (item: T) => RuleTreeItemMeta
): RuleTreeResult<T> {
  const repoMap = new Map<string, { repoKey: string; repoLabel: string; modules: Map<string, { moduleKey: string; moduleLabel: string; rows: Array<{ item: T; meta: RuleTreeItemMeta }> }> }>()

  for (const item of items) {
    const meta = getMeta(item)
    const bucket = deriveRuleTreeBucket(meta.settings)
    let repoEntry = repoMap.get(bucket.repoKey)
    if (!repoEntry) {
      repoEntry = { repoKey: bucket.repoKey, repoLabel: bucket.repoLabel, modules: new Map() }
      repoMap.set(bucket.repoKey, repoEntry)
    }
    let moduleEntry = repoEntry.modules.get(bucket.moduleKey)
    if (!moduleEntry) {
      moduleEntry = { moduleKey: bucket.moduleKey, moduleLabel: bucket.moduleLabel, rows: [] }
      repoEntry.modules.set(bucket.moduleKey, moduleEntry)
    }
    moduleEntry.rows.push({ item, meta })
  }

  const repos: RuleTreeRepoGroup<T>[] = [...repoMap.values()]
    .map(repo => {
      const modules: RuleTreeModuleGroup<T>[] = [...repo.modules.values()]
        .map(mod => {
          mod.rows.sort((a, b) => {
            const reqDiff = Number(Boolean(b.meta.required)) - Number(Boolean(a.meta.required))
            if (reqDiff !== 0) return reqDiff
            const prioDiff = (b.meta.priority ?? 0) - (a.meta.priority ?? 0)
            if (prioDiff !== 0) return prioDiff
            return a.meta.title.localeCompare(b.meta.title, 'zh-CN')
          })
          return { moduleKey: mod.moduleKey, moduleLabel: mod.moduleLabel, items: mod.rows.map(row => row.item) }
        })
        .sort((a, b) => {
          if (a.moduleKey === '__general__') return 1
          if (b.moduleKey === '__general__') return -1
          return b.items.length - a.items.length || a.moduleLabel.localeCompare(b.moduleLabel, 'zh-CN')
        })
      const totalCount = modules.reduce((sum, mod) => sum + mod.items.length, 0)
      return { repoKey: repo.repoKey, repoLabel: repo.repoLabel, totalCount, modules }
    })
    .sort((a, b) => {
      const orderDiff = repoSortOrder(a.repoKey) - repoSortOrder(b.repoKey)
      if (orderDiff !== 0) return orderDiff
      return b.totalCount - a.totalCount || a.repoLabel.localeCompare(b.repoLabel, 'zh-CN')
    })

  return {
    repos,
    totalCount: items.length,
    shouldAutoGroup: items.length >= RULE_TREE_AUTO_GROUP_THRESHOLD,
    canToggleGroup: items.length >= RULE_TREE_MANUAL_TOGGLE_THRESHOLD,
  }
}
