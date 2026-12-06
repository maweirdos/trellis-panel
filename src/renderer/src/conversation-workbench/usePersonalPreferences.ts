import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import type { PersonalPreference, PersonalPreferenceList, PersonalPreferenceUsage } from '../../../shared/conversation/preferences'
import { PERSONAL_PREFERENCE_LIMIT, PERSONAL_PREFERENCE_TEXT_LIMIT } from '../../../shared/conversation/preferences'
import { useCrux } from '../crux/store'

export type PersonalPreferencesState = {
  readonly available: boolean
  readonly loading: boolean
  readonly busy: boolean
  readonly failed: boolean
  readonly error: string
  readonly list: PersonalPreferenceList | null
  readonly usage: PersonalPreferenceUsage | null
  readonly draftKey: string
}

/** Enabled preference count for the composer notice. Only plain Work chat uses this. */
export function usePersonalPreferenceNotice(enabled: boolean): { count: number } {
  const context = useCrux(state => state.workspaceContext)
  const workspaceKey = context.key
  const owner = JSON.stringify([workspaceKey, context.actorId, context.instanceId, context.epoch])
  const [result, setResult] = useState<{ owner: string; count: number }>()
  useEffect(() => {
    if (!enabled || typeof api.conversationPersonalPreferences !== 'function') return
    let live = true
    const load = (): void => {
      void api.conversationPersonalPreferences({ action: 'list', workspaceKey }).then(reply => {
        if (live && reply.ok && 'preferences' in reply.value) {
          setResult({ owner, count: reply.value.preferences.filter(item => item.enabled).length })
        }
      }).catch(() => { /* The panel shows the failure; the composer keeps ordinary chat working. */ })
    }
    load()
    const timer = window.setInterval(load, 15000)
    return () => { live = false; window.clearInterval(timer) }
  }, [enabled, owner, workspaceKey])
  return { count: enabled && result?.owner === owner ? result.count : 0 }
}

export function usePersonalPreferences(): {
  readonly state: PersonalPreferencesState
  readonly refresh: () => Promise<void>
  readonly save: (id: string, text: string, expectedRevision: string | null) => Promise<void>
  readonly toggle: (item: PersonalPreference) => Promise<void>
  readonly remove: (item: PersonalPreference) => Promise<void>
  readonly clearUsage: () => Promise<void>
} {
  const workspaceKey = useCrux(state => state.workspaceContext?.key) ?? 'local'
  const available = typeof api.conversationPersonalPreferences === 'function'
  const [list, setList] = useState<PersonalPreferenceList | null>(null)
  const [usage, setUsage] = useState<PersonalPreferenceUsage | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [error, setError] = useState('')
  const live = useRef(true)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])

  const run = useCallback(async (request: () => Promise<void>): Promise<void> => {
    if (!available || !live.current) return
    setBusy(true); setFailed(false); setError('')
    try { await request() }
    catch (cause) { if (live.current) { setFailed(true); setError(cause instanceof Error ? cause.message : '个人习惯操作失败。') } }
    finally { if (live.current) setBusy(false) }
  }, [available])

  const apply = useCallback((reply: { ok: true; value: PersonalPreferenceList | PersonalPreferenceUsage } | { ok: false; error: string }): void => {
    if (!reply.ok) { setFailed(true); setError(reply.error); return }
    if ('preferences' in reply.value) { setList(reply.value); setFailed(false); setError('') }
  }, [])
  const applyUsage = useCallback((reply: { ok: true; value: PersonalPreferenceList | PersonalPreferenceUsage } | { ok: false; error: string }): void => {
    if (reply.ok && 'lastInjection' in reply.value) setUsage(reply.value)
  }, [])

  const refresh = useCallback((): Promise<void> => run(async () => {
    setLoading(true)
    try {
      const reply = await api.conversationPersonalPreferences({ action: 'list', workspaceKey })
      const used = await api.conversationPersonalPreferences({ action: 'usage', workspaceKey })
      if (live.current) { apply(reply); applyUsage(used) }
    } finally { if (live.current) setLoading(false) }
  }), [apply, applyUsage, run, workspaceKey])

  useEffect(() => { void refresh() }, [refresh])

  const save = useCallback((id: string, text: string, expectedRevision: string | null): Promise<void> => run(async () => {
    const reply = await api.conversationPersonalPreferences({ action: 'save', workspaceKey, id, text, expectedRevision })
    if (live.current) apply(reply)
  }), [apply, run, workspaceKey])
  const toggle = useCallback((item: PersonalPreference): Promise<void> => run(async () => {
    const reply = await api.conversationPersonalPreferences({ action: 'save', workspaceKey, id: item.id, text: item.text, enabled: !item.enabled, expectedRevision: item.revision })
    if (live.current) apply(reply)
  }), [apply, run, workspaceKey])
  const remove = useCallback((item: PersonalPreference): Promise<void> => run(async () => {
    const reply = await api.conversationPersonalPreferences({ action: 'delete', workspaceKey, id: item.id, expectedRevision: item.revision })
    if (live.current) apply(reply)
  }), [apply, run, workspaceKey])
  const clearUsage = useCallback((): Promise<void> => run(async () => {
    const reply = await api.conversationPersonalPreferences({ action: 'usage', workspaceKey, clear: true })
    if (live.current) applyUsage(reply)
  }), [applyUsage, run, workspaceKey])

  return {
    state: { available, loading, busy, failed, error, list, usage, draftKey: workspaceKey },
    refresh, save, toggle, remove, clearUsage,
  }
}

export const personalPreferenceLimits = { text: PERSONAL_PREFERENCE_TEXT_LIMIT, count: PERSONAL_PREFERENCE_LIMIT } as const
