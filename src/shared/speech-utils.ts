import type {
  SpeechBenchmarkTier,
  SpeechCustomWordEntry,
  SpeechMicrophoneEntry,
  SpeechModelBenchmark,
  SpeechModelItem,
  SpeechModelSort,
  SpeechRecommendationRole,
} from './speech'

const RECOMMENDATION_POLICY = {
  dictationSeconds: 30,
  freeWaitSeconds: 3,
  waitWeight: 0.5,
  overallMaxWaitSeconds: 5,
  maxLanguageErrorPercent: 20,
  noteMinErrorPercent: 15,
  experimentalMaxErrorPercent: 30,
  accurateMaxWaitSeconds: 10,
  fastMaxWaitSeconds: 4,
} as const

type RecommendationModel = {
  readonly id: string
  readonly languages: readonly string[]
  readonly benchmark?: SpeechModelBenchmark
}

/** Reference accuracy/speed picks for local speech transcription benchmark policy. */
export function recommendSpeechModels(
  models: readonly RecommendationModel[],
  languages: readonly string[],
  tier: SpeechBenchmarkTier | undefined,
): Map<string, SpeechRecommendationRole> {
  const wanted = [...new Set(languages)]
  const roles = new Map<string, SpeechRecommendationRole>()
  if (wanted.length === 0 || tier === undefined) return roles
  const policy = RECOMMENDATION_POLICY
  const scored = models.flatMap((model) => {
    if (!wanted.every((language) => model.languages.includes(language))) return []
    const errors = wanted.map((language) => model.benchmark?.accuracy[language]?.errorPercent)
    const wait = model.benchmark?.secondsPer30s[tier]
    if (
      wait == null ||
      !Number.isFinite(wait) ||
      wait < 0 ||
      errors.some((error) => error === undefined || !Number.isFinite(error) || error < 0)
    ) {
      return []
    }
    const measured = errors as number[]
    const error = Math.exp(
      measured.reduce((sum, value) => sum + Math.log(Math.max(value, 0.001)), 0) / measured.length,
    )
    return [
      {
        id: model.id,
        error,
        worst: Math.max(...measured),
        wait,
        cost: error + policy.waitWeight * Math.max(0, wait - policy.freeWaitSeconds),
      },
    ]
  })
  if (scored.length === 0) return roles
  const useful = scored.filter((model) => model.worst < policy.maxLanguageErrorPercent)
  const pool = useful.length ? useful : scored
  const lowest = (items: typeof scored, score: (item: (typeof scored)[number]) => number) =>
    items.reduce<(typeof scored)[number] | undefined>(
      (best, item) => (best === undefined || score(item) < score(best) ? item : best),
      undefined,
    )
  const withinBudget = pool.filter((model) => model.wait <= policy.overallMaxWaitSeconds)
  const best = (
    useful.length
      ? lowest(withinBudget.length ? withinBudget : pool, (model) => model.cost)
      : lowest(pool, (model) => model.worst + model.error / 1000)
  )!
  const quicker = pool.filter((model) => model.wait < best.wait)
  const fast = useful.length
    ? (lowest(
        quicker.filter((model) => model.wait <= policy.fastMaxWaitSeconds),
        (model) => model.error,
      ) ?? lowest(quicker, (model) => model.wait + model.error / 1000))
    : undefined
  const accurate = useful.length
    ? lowest(
        pool.filter((model) => model.error < best.error && model.wait <= policy.accurateMaxWaitSeconds),
        (model) => model.error,
      )
    : undefined
  for (const [model, role] of [
    [best, 'recommended'],
    [fast, 'faster'],
    [accurate, 'accurate'],
  ] as const) {
    if (model && !roles.has(model.id)) roles.set(model.id, role)
  }
  return roles
}

export function effectiveSpeechLanguage(
  model: { readonly languages: readonly string[]; readonly supportsLanguageDetection: boolean },
  intent: string,
): string {
  if (model.languages.length === 1) return model.languages[0]!
  if (intent !== 'auto' && model.languages.includes(intent)) return intent
  if (model.supportsLanguageDetection) return 'auto'
  return model.languages.find((language) => language === 'en') ?? model.languages[0] ?? 'auto'
}

export function chooseSetupSpeechModel<
  Model extends RecommendationModel & {
    readonly supportsLanguageDetection: boolean
  },
>(
  models: readonly Model[],
  input: {
    readonly selectedModelId: string
    readonly intent: string
    readonly preferred: readonly string[]
    readonly benchmarkTier: SpeechBenchmarkTier | undefined
  },
): { model: Model; language: string | null; recommended: boolean } | undefined {
  if (input.intent === 'auto' && input.preferred.length === 0) {
    const model = models.find(({ id }) => id === input.selectedModelId)
    return model && { model, language: null, recommended: false }
  }
  for (const language of input.intent === 'auto' ? input.preferred : [input.intent]) {
    const capable = models.filter((model) => {
      const effective = effectiveSpeechLanguage(model, input.intent)
      return effective === language || (effective === 'auto' && model.languages.includes(language))
    })
    const recommendedId = recommendSpeechModels(capable, [language], input.benchmarkTier)
      .keys()
      .next().value
    const model =
      capable.find(({ id }) => id === input.selectedModelId) ??
      capable.find(({ id }) => id === recommendedId) ??
      capable[0]
    if (model) return { model, language, recommended: model.id === recommendedId }
  }
  return undefined
}

const modelSortOrder = (model: SpeechModelItem): number => {
  if (model.active) return 0
  if (model.state === 'installed') return 1
  if (model.state === 'downloading' || model.state === 'verifying') return 2
  return 3
}

export function filterSpeechModels(
  models: readonly SpeechModelItem[],
  options: {
    readonly search: string
    readonly languages: readonly string[]
    readonly downloadedOnly: boolean
    readonly sort: SpeechModelSort
    readonly accuracyLanguage: string
    readonly benchmarkTier: SpeechBenchmarkTier | undefined
  },
  recommendations = recommendSpeechModels(models, options.languages, options.benchmarkTier),
): SpeechModelItem[] {
  const query = options.search.trim().toLocaleLowerCase()
  const ranks = new Map([...recommendations.keys()].map((id, index) => [id, index]))
  const score = (model: SpeechModelItem): number => {
    switch (options.sort) {
      case 'size':
        return model.size
      case 'accuracy':
        return model.benchmark?.accuracy[options.accuracyLanguage]?.errorPercent ?? Infinity
      case 'speed':
        return options.benchmarkTier === undefined
          ? Infinity
          : (model.benchmark?.secondsPer30s[options.benchmarkTier] ?? Infinity)
      case 'recommended':
        return modelSortOrder(model) * 4 + (ranks.get(model.id) ?? 3)
    }
  }
  return [...models]
    .filter(
      (model) =>
        options.languages.every((language) => model.languages.includes(language)) &&
        (!options.downloadedOnly || model.state === 'installed') &&
        (!query || `${model.name} ${model.description} ${model.id}`.toLocaleLowerCase().includes(query)),
    )
    .sort((left, right) => score(left) - score(right) || modelSortOrder(left) - modelSortOrder(right))
}

const COMMON_LANGUAGES = [
  'zh', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'ru', 'pt', 'it',
  'ar', 'hi', 'vi', 'th', 'id', 'nl', 'pl', 'tr', 'uk', 'sv',
]

const languageNamesByLocale = new Map<string, Intl.DisplayNames>()

export function speechLanguageLabel(code: string, locale = 'zh-CN'): string {
  if (!code) return ''
  try {
    let display = languageNamesByLocale.get(locale)
    if (!display) {
      display = new Intl.DisplayNames([locale], { type: 'language' })
      languageNamesByLocale.set(locale, display)
    }
    return display.of(code) ?? code
  } catch {
    return code
  }
}

export function orderSpeechLanguages(
  languages: readonly string[],
  preferred: readonly string[],
  locale = 'zh-CN',
): string[] {
  const order = [...new Set([...preferred, ...COMMON_LANGUAGES])]
  const rank = new Map(order.map((code, index) => [code, index]))
  return [...languages].sort(
    (left, right) =>
      (rank.get(left) ?? order.length) - (rank.get(right) ?? order.length) ||
      speechLanguageLabel(left, locale).localeCompare(speechLanguageLabel(right, locale), locale),
  )
}

export function formatSpeechSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  const mb = bytes / (1024 * 1024)
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`
  return `${Math.round(mb)} MB`
}

export function normalizeSpeechTerm(value: string): string {
  return value.replace(/\s+/g, ' ').trim().normalize('NFC')
}

export function normalizeSpeechCustomWords(words: readonly SpeechCustomWordEntry[]): SpeechCustomWordEntry[] {
  const seen = new Set<string>()
  const out: SpeechCustomWordEntry[] = []
  for (const item of words) {
    if (!item || typeof item.term !== 'string') continue
    const preferred = normalizeSpeechTerm(item.term)
    const key = preferred.toLocaleLowerCase()
    if (!preferred || preferred.length > 50 || seen.has(key)) continue
    seen.add(key)
    const aliases: string[] = []
    if (Array.isArray(item.aliases)) {
      for (const rawAlias of item.aliases) {
        if (typeof rawAlias !== 'string') continue
        const value = normalizeSpeechTerm(rawAlias)
        const aliasKey = value.toLocaleLowerCase()
        if (!value || value.length > 50 || seen.has(aliasKey)) continue
        seen.add(aliasKey)
        aliases.push(value)
        if (aliases.length >= 8) break
      }
    }
    out.push({ term: preferred, aliases })
    if (out.length >= 100) break
  }
  return out
}

const SYSTEM_DEFAULT_MIC: SpeechMicrophoneEntry = { kind: 'default' }
const ALIAS_DEVICE_IDS = new Set(['', 'default', 'communications'])

export function isSystemDefaultDeviceId(deviceId: string): boolean {
  return ALIAS_DEVICE_IDS.has(deviceId)
}

export function microphoneEntryKey(entry: SpeechMicrophoneEntry): string {
  return entry.kind === 'default' ? 'default' : `device:${entry.deviceId}`
}

export function normalizeMicrophoneOrder(entries: readonly SpeechMicrophoneEntry[] | undefined): SpeechMicrophoneEntry[] {
  if (!entries || entries.length === 0) return [SYSTEM_DEFAULT_MIC]
  const keys = new Set<string>()
  const order: SpeechMicrophoneEntry[] = []
  for (const entry of entries) {
    if (!entry || (entry.kind !== 'default' && (entry.kind !== 'device' || typeof entry.deviceId !== 'string'))) continue
    if (entry.kind === 'device' && ALIAS_DEVICE_IDS.has(entry.deviceId)) continue
    const key = microphoneEntryKey(entry)
    if (keys.has(key)) continue
    keys.add(key)
    order.push(entry.kind === 'default' ? SYSTEM_DEFAULT_MIC : { kind: 'device', deviceId: entry.deviceId, label: String(entry.label ?? '') })
  }
  if (!keys.has('default')) order.push(SYSTEM_DEFAULT_MIC)
  return order.slice(0, 32)
}

export function rememberMicrophones(
  order: readonly SpeechMicrophoneEntry[],
  devices: readonly { deviceId: string; label: string }[],
): SpeechMicrophoneEntry[] {
  let next: SpeechMicrophoneEntry[] | null = null
  let insertAt = order.findIndex((entry) => entry.kind === 'default') + 1
  if (insertAt <= 0) insertAt = order.length
  for (const device of devices) {
    if (!device.label || ALIAS_DEVICE_IDS.has(device.deviceId)) continue
    const current: readonly SpeechMicrophoneEntry[] = next ?? order
    const index = current.findIndex(
      (entry) => entry.kind === 'device' && entry.deviceId === device.deviceId,
    )
    const existing = current[index]
    if (existing?.kind === 'device' && existing.label === device.label) continue
    next ??= [...order]
    const entry: SpeechMicrophoneEntry = {
      kind: 'device',
      deviceId: device.deviceId,
      label: device.label,
    }
    if (index !== -1) {
      next[index] = entry
      continue
    }
    next.splice(insertAt, 0, entry)
    insertAt += 1
  }
  return next ?? [...order]
}

export function preferredMicrophone(
  order: readonly SpeechMicrophoneEntry[],
  devices: readonly { deviceId: string; label: string }[],
): SpeechMicrophoneEntry {
  const normalized = normalizeMicrophoneOrder(order)
  if (devices.every((device) => !device.deviceId)) return normalized[0] ?? SYSTEM_DEFAULT_MIC
  return (
    normalized.find(
      (entry) =>
        entry.kind === 'default' || devices.some((device) => device.deviceId === entry.deviceId),
    ) ?? SYSTEM_DEFAULT_MIC
  )
}

export function preferredMicrophoneId(
  order: readonly SpeechMicrophoneEntry[],
  devices: readonly { deviceId: string; label: string }[],
): string {
  const entry = preferredMicrophone(order, devices)
  return entry.kind === 'device' ? entry.deviceId : ''
}

export function moveMicrophone(
  order: readonly SpeechMicrophoneEntry[],
  key: string,
  steps: number,
): SpeechMicrophoneEntry[] {
  const from = order.findIndex((entry) => microphoneEntryKey(entry) === key)
  const to = Math.max(0, Math.min(order.length - 1, from + steps))
  if (from === -1 || from === to) return [...order]
  const next = [...order]
  const [entry] = next.splice(from, 1)
  if (!entry) return [...order]
  next.splice(to, 0, entry)
  return next
}

export function preferMicrophone(
  order: readonly SpeechMicrophoneEntry[],
  entry: SpeechMicrophoneEntry,
): SpeechMicrophoneEntry[] {
  const key = microphoneEntryKey(entry)
  const existing = order.find((candidate) => microphoneEntryKey(candidate) === key)
  return [existing ?? entry, ...order.filter((candidate) => microphoneEntryKey(candidate) !== key)]
}

export function forgetMicrophone(
  order: readonly SpeechMicrophoneEntry[],
  key: string,
): SpeechMicrophoneEntry[] {
  return key === 'default' ? [...order] : order.filter((entry) => microphoneEntryKey(entry) !== key)
}

export function preferredSpeechLanguages(): string[] {
  if (typeof navigator === 'undefined') return ['zh', 'en']
  const list = [...(navigator.languages ?? []), navigator.language].filter(Boolean)
  const codes = list.map((tag) => tag.toLowerCase().split(/[-_]/)[0]!).filter(Boolean)
  return [...new Set(codes.length ? codes : ['zh', 'en'])]
}
