import { taskInputCanonical } from '../../../shared/team-canonical'
import {
  PERSONAL_PREFERENCE_LIMIT, PERSONAL_PREFERENCE_PROMPT_HEADER, PERSONAL_PREFERENCE_TEXT_LIMIT,
  personalPreferenceActionSchema, type PersonalPreferenceApplied, type PersonalPreferenceList, type PersonalPreferenceUsage,
} from '../../../shared/conversation/preferences'
import { checkedDirectory, components, hash, ownedDirectory, pathKey } from '../private-conversations/files'
import { readOptional, writeRevision } from '../private-conversations/requirement-files'
import { z } from 'zod'
import { unlinkSync } from 'node:fs'
import { cruxWorkspaceStatus } from '../crux/connection-service'
import type { CruxWorkspaceContext } from '../../../shared/crux-remote'
import { userInfo } from 'node:os'

const directory = 'conversation-v2-preferences'
const fileLimit = 2 * 1024 * 1024
const storedSchema = z.object({ entries: z.array(z.object({
  id: z.string().uuid(), text: z.string().trim().min(1).max(PERSONAL_PREFERENCE_TEXT_LIMIT),
  enabled: z.boolean(), updatedAt: z.number().int().nonnegative().safe(),
}).strict()).max(PERSONAL_PREFERENCE_LIMIT) }).strict()
const usageSchema = z.object({ commandId: z.string().uuid(), kind: z.enum(['create', 'dispatch']), occurredAt: z.number().int().nonnegative().safe(),
  applied: z.array(z.object({ id: z.string().uuid(), revision: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).max(PERSONAL_PREFERENCE_LIMIT) }).strict()
type Stored = z.infer<typeof storedSchema>
type Scope = PersonalPreferenceList['scope']
type Usage = z.infer<typeof usageSchema>

export interface PersonalPreferenceScopeSource {
  (): Promise<Scope>
}

/** Per-identity personal preference store. Renderer never chooses the identity; main resolves it per call. */
export class PersonalPreferences {
  private readonly lanes = new Map<string, Promise<unknown>>()

  constructor(private readonly profile: string, private readonly identity: PersonalPreferenceScopeSource) {}

  async list(raw: unknown): Promise<PersonalPreferenceList> {
    const input = personalPreferenceActionSchema.parse(raw)
    if (input.action !== 'list') throw Error('请使用读取习惯的操作。')
    return this.readAll(await this.identity())
  }

  async save(raw: unknown): Promise<PersonalPreferenceList> {
    const input = personalPreferenceActionSchema.parse(raw)
    if (input.action !== 'save') throw Error('请使用保存习惯的操作。')
    if (sensitiveText(input.text)) throw Error('这段内容像是密钥、令牌或敏感号段，没有保存。')
    const scope = await this.identity()
    return this.mutate(scope, stored => {
      const index = stored.entries.findIndex(entry => entry.id === input.id)
      const previous = stored.entries[index]
      if (previous && this.revisionOf(previous) !== input.expectedRevision) throw Error('这条习惯已在别处修改，请重新读取后比较。')
      if (!previous && input.expectedRevision !== null) throw Error('这条习惯已被删除，不能按旧修订保存。')
      const entry = { id: input.id, text: input.text, enabled: input.enabled ?? previous?.enabled ?? true, updatedAt: Date.now() }
      return { entries: index < 0 ? [...stored.entries, entry] : stored.entries.map((item, position) => position === index ? entry : item) }
    })
  }

  async delete(raw: unknown): Promise<PersonalPreferenceList> {
    const input = personalPreferenceActionSchema.parse(raw)
    if (input.action !== 'delete') throw Error('请使用删除习惯的操作。')
    const scope = await this.identity()
    return this.mutate(scope, stored => {
      const index = stored.entries.findIndex(entry => entry.id === input.id)
      if (index < 0 || this.revisionOf(stored.entries[index]) !== input.expectedRevision) throw Error('这条习惯已被删除或修改，请重新读取。')
      return { entries: stored.entries.filter((_, position) => position !== index) }
    })
  }

  /** Enabled texts for the plain personal Work send path. Team task generation never calls this. */
  async enabledForInjection(): Promise<{ text: string; applied: { id: string; revision: string }[] }> {
    const stored = this.readAll(await this.identity())
    const applied = stored.preferences.filter(entry => entry.enabled)
    if (!applied.length) return { text: '', applied: [] }
    const text = [
      PERSONAL_PREFERENCE_PROMPT_HEADER,
      ...applied.map(entry => `- ${entry.text}`),
    ].join('\n')
    return { text, applied: applied.map(({ id, revision }) => ({ id, revision })) }
  }

  /** Durable local diagnostic for the panel: what the last personal Work send actually carried. */
  async usage(raw: unknown): Promise<PersonalPreferenceUsage> {
    const input = personalPreferenceActionSchema.parse(raw)
    if (input.action !== 'usage') throw Error('请使用读取习惯使用的操作。')
    const scope = await this.identity()
    const existing = readOptional(this.profile, this.usageFile(scope.identityKey), fileLimit)
    const lastInjection = existing ? usageSchema.parse(JSON.parse(existing.bytes.toString('utf8'))) : null
    const stored = this.readAll(scope)
    return { scope, applied: stored.preferences.filter(entry => entry.enabled).map(({ id, revision }) => ({ id, revision })), lastInjection }
  }

  /** Called by the personal Work send path after the engine accepted the original command. */
  async recordUsage(scope: Scope, commandId: string, kind: 'create' | 'dispatch', applied: PersonalPreferenceApplied[]): Promise<void> {
    if (!applied.length) return
    const next: Usage = { commandId, kind, occurredAt: Date.now(), applied }
    const file = this.usageFile(scope.identityKey)
    const previous = readOptional(this.profile, file, fileLimit)
    writeRevision(this.profile, file, Buffer.from(JSON.stringify(next)), previous ? hash(previous.bytes) : null, () => true)
  }

  /** Remove the retained local diagnostic; it is evidence only, not a durable preference. */
  async clearUsage(raw: unknown): Promise<PersonalPreferenceUsage> {
    const input = personalPreferenceActionSchema.parse(raw)
    if (input.action !== 'usage' || !input.clear) throw Error('请使用删除习惯使用记录的操作。')
    const scope = await this.identity()
    const file = this.usageFile(scope.identityKey)
    const existing = readOptional(this.profile, file, fileLimit)
    if (existing) unlinkSync(components(this.profile, file))
    const stored = this.readAll(scope)
    return { scope, applied: stored.preferences.filter(entry => entry.enabled).map(({ id, revision }) => ({ id, revision })), lastInjection: null }
  }

  private readAll(scope: Scope): PersonalPreferenceList {
    const existing = readOptional(this.profile, this.file(scope.identityKey), fileLimit)
    const stored: Stored = existing ? storedSchema.parse(JSON.parse(existing.bytes.toString('utf8'))) : { entries: [] }
    return { scope, preferences: stored.entries.map(entry => ({ id: entry.id, text: entry.text, enabled: entry.enabled, revision: this.revisionOf(entry) })) }
  }

  private async mutate(scope: Scope, update: (stored: Stored) => Stored): Promise<PersonalPreferenceList> {
    const previous = this.lanes.get(scope.identityKey) ?? Promise.resolve()
    const next = previous.then(() => this.mutateNow(scope, update), () => this.mutateNow(scope, update))
    this.lanes.set(scope.identityKey, next)
    try { return await next } finally { if (this.lanes.get(scope.identityKey) === next) this.lanes.delete(scope.identityKey) }
  }

  private mutateNow(scope: Scope, update: (stored: Stored) => Stored): PersonalPreferenceList {
    const file = this.file(scope.identityKey)
    const existing = readOptional(this.profile, file, fileLimit)
    const stored: Stored = existing ? storedSchema.parse(JSON.parse(existing.bytes.toString('utf8'))) : { entries: [] }
    const next = storedSchema.parse(update(stored))
    writeRevision(this.profile, file, Buffer.from(JSON.stringify(next)), existing ? hash(existing.bytes) : null, () => true)
    return { scope, preferences: next.entries.map(entry => ({ id: entry.id, text: entry.text, enabled: entry.enabled, revision: this.revisionOf(entry) })) }
  }

  private file(identityKey: string): string {
    ownedDirectory(this.profile, directory)
    return `${directory}/${hash(identityKey)}.json`
  }

  private usageFile(identityKey: string): string {
    ownedDirectory(this.profile, directory)
    return `${directory}/${hash(identityKey)}.usage.json`
  }

  private revisionOf(entry: Stored['entries'][number]): string {
    return hash(taskInputCanonical({ id: entry.id, text: entry.text, enabled: entry.enabled, updatedAt: entry.updatedAt }))
  }
}

/** Conservative reject list; a false positive only means the text stays in the current conversation. */
export function sensitiveText(text: string): boolean {
  const compact = text.replaceAll(/\s+/g, '')
  const patterns = [
    /^[a-z0-9+/=_-]{32,}$/i,
    /(?:sk|pk|ghp|gho|xox[abp]|akia)[._-][a-z0-9_-]{16,}/i,
    /(?:密码|口令|token|secret|api[_-]?key|密钥)\s*[:=：]\s*\S{4,}/i,
    /(?:password|passwd|pwd)\s*[:=：]\s*\S{4,}/i,
    /(?:密码|口令|token|secret|api[_-]?key|密钥)[:=：]\S{4,}/i,
    /(?:password|passwd|pwd)[:=：]\S{4,}/i,
    /1[3-9]\d{9}/,
    /\b\d{15,19}\b/,
    /\b\d{17}[\dxX]\b/,
  ]
  return patterns.some(pattern => pattern.test(compact) || pattern.test(text))
}

/** Identity partition for personal preferences. Switching team spaces keeps the same partition; switching accounts changes it. */
export function personalPreferenceScope(profile: string, context: CruxWorkspaceContext): Scope {
  if (context.state === 'local') return {
    identityKey: `local:${hash(JSON.stringify([pathKey(checkedDirectory(profile)), userInfo().username]))}`, label: '本机个人', signedIn: false,
  }
  if ((context.state === 'connected' || context.state === 'offline') && context.actorId && context.connectionId) {
    return { identityKey: context.origin ? `account:${context.origin}:${context.actorId}` : `account:${context.actorId}`,
      label: '当前团队账号', signedIn: true }
  }
  throw Error('当前账号身份暂不可核对。')
}

export async function personalPreferenceIdentity(profile: string): Promise<Scope> {
  return personalPreferenceScope(profile, await cruxWorkspaceStatus())
}

export function isPersonalPreferenceConnectionSelected(profile: string, connectionId: string | null): boolean {
  try {
    const selection = readOptional(profile, 'crux-remote/selection.json', 4096)
    const actual = selection ? z.object({ connectionId: z.uuid().nullable() }).strict().parse(JSON.parse(selection.bytes.toString('utf8'))).connectionId : null
    return actual === connectionId
  } catch {
    return false
  }
}
