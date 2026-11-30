import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { OpenArtifactIntentSuggestion, OpenArtifactPushEvent } from '../../../shared/open-artifact'
import { api, hasIpc } from '../api'
import { isOpenArtifactUrl } from './chatProjectFileLinks'
import { conversationArtifactSurface, type ConversationArtifactSurface } from './conversationRightPanelStore'

function parseOrigin(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

interface UseConversationOpenArtifactInput {
  readonly interactive: boolean
  readonly writable: boolean
  readonly root: string
  readonly source: 'code' | 'native' | 'work' | 'task'
  readonly threadId?: string
  readonly agentName?: string
  readonly agentRole?: string
  readonly draft: string
  readonly onOpenArtifactSurface: (surface: ConversationArtifactSurface) => void
  readonly onCloseArtifactSurface?: (artifactId: string) => void
  readonly onReloadArtifactSurface?: (artifactId: string) => void
  readonly onSetDraft: (text: string) => void
  readonly onFocusComposer: () => void
}

export function useConversationOpenArtifact({
  interactive,
  writable,
  root,
  source,
  threadId,
  agentName,
  agentRole,
  draft,
  onOpenArtifactSurface,
  onCloseArtifactSurface,
  onReloadArtifactSurface,
  onSetDraft,
  onFocusComposer
}: UseConversationOpenArtifactInput) {
  const [threadEnabled, setThreadEnabled] = useState(false)
  const [enabling, setEnabling] = useState(false)
  const [suggestion, setSuggestion] = useState<OpenArtifactIntentSuggestion | null>(null)
  const [dismissedDraft, setDismissedDraft] = useState('')
  const [pendingWake, setPendingWake] = useState<Extract<OpenArtifactPushEvent, { kind: 'wake' }> | null>(null)
  const [daemonOrigin, setDaemonOrigin] = useState<string | null>(null)
  const threadRef = useRef(threadId)
  threadRef.current = threadId
  const wakeSuppressUntilRef = useRef(0)

  const suppressNextWake = useCallback((durationMs = 3500): void => {
    wakeSuppressUntilRef.current = Math.max(wakeSuppressUntilRef.current, Date.now() + durationMs)
    setPendingWake(null)
  }, [])

  useEffect(() => {
    if (!interactive || !hasIpc || !api.openArtifact) return
    let cancelled = false
    void api.openArtifact.status().then((res) => {
      if (!cancelled && res.ok) setDaemonOrigin(parseOrigin(res.status.daemonUrl))
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [interactive])

  useEffect(() => {
    setPendingWake(null)
    setSuggestion(null)
    setDismissedDraft('')
    if (!hasIpc || !api.openArtifact || !threadId) {
      setThreadEnabled(false)
      return
    }
    let cancelled = false
    void api.openArtifact.threadState({ threadId }).then((res) => {
      if (!cancelled && res.ok) setThreadEnabled(res.thread.enabled)
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [threadId])

  useEffect(() => {
    if (!interactive || !hasIpc || !api.openArtifact) return
    return api.openArtifact.onEvent((event) => {
      if (event.kind === 'status') {
        setDaemonOrigin(parseOrigin(event.status.daemonUrl))
        return
      }
      if (event.kind === 'open') {
        const currentThread = threadRef.current
        if (!event.target.sessionId || !currentThread || event.target.sessionId === currentThread) {
          onOpenArtifactSurface(conversationArtifactSurface({
            artifactId: event.target.id,
            url: event.target.url,
            title: event.target.title,
            viewUrl: event.target.viewUrl,
            artifactType: event.target.type
          }))
        }
        return
      }
      if (event.kind === 'artifact' && event.change === 'removed') {
        const currentThread = threadRef.current
        if (!event.sessionId || !currentThread || event.sessionId === currentThread) {
          onCloseArtifactSurface?.(event.artifact.id)
        }
        return
      }
      if (event.kind === 'artifact' && event.change === 'updated' && event.reloaded) {
        const currentThread = threadRef.current
        if (!event.sessionId || !currentThread || event.sessionId === currentThread) {
          onReloadArtifactSurface?.(event.artifact.id)
        }
        return
      }
      if (event.kind === 'artifact' && event.change === 'updated' && event.artifact.viewUrl) {
        const currentThread = threadRef.current
        if (currentThread && event.sessionId === currentThread) {
          onOpenArtifactSurface(conversationArtifactSurface({
            artifactId: event.artifact.id,
            url: event.artifact.url,
            title: event.artifact.title,
            viewUrl: event.artifact.viewUrl,
            artifactType: event.artifact.type
          }))
        }
        return
      }
      if (event.kind === 'wake' && event.threadId && event.threadId === threadRef.current) {
        if (Date.now() < wakeSuppressUntilRef.current) return
        setPendingWake(event)
      }
    })
  }, [interactive, onCloseArtifactSurface, onOpenArtifactSurface, onReloadArtifactSurface])

  useEffect(() => {
    if (!interactive || !writable || !hasIpc || !api.openArtifact) {
      setSuggestion(null)
      return
    }
    const trimmed = draft.trim()
    if (!trimmed || trimmed.length < 4 || trimmed.startsWith('/') || trimmed === dismissedDraft || threadEnabled) {
      setSuggestion(null)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      void api.openArtifact?.detectIntent({
        text: trimmed.slice(0, 20_000),
        source,
        ...(agentName ? { agentName: agentName.slice(0, 120) } : {}),
        ...(agentRole ? { agentRole: agentRole.slice(0, 200) } : {}),
        cwd: root,
        ...(threadId ? { threadId } : {})
      }).then((res) => {
        if (cancelled) return
        if (res.ok && res.suggestion && res.suggestion.matched && !res.suggestion.explicitCommand) {
          setSuggestion(res.suggestion)
        } else {
          setSuggestion(null)
        }
      }).catch(() => {
        if (!cancelled) setSuggestion(null)
      })
    }, 360)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [interactive, writable, draft, dismissedDraft, threadEnabled, source, agentName, agentRole, root, threadId])

  const acceptSuggestion = useCallback(async (): Promise<void> => {
    if (!suggestion || !hasIpc || !api.openArtifact) return
    setEnabling(true)
    try {
      if (threadId) {
        const res = await api.openArtifact.enableThread({
          threadId,
          cwd: root,
          preferredType: suggestion.recommendedType,
          source: 'intent-card'
        })
        if (res.ok) setThreadEnabled(true)
      }
      const nextDraft = draft.trim().startsWith('/artifacts')
        ? draft
        : `/artifacts ${suggestion.recommendedType} ${draft.trim()}`
      onSetDraft(nextDraft)
      setSuggestion(null)
      onFocusComposer()
    } finally {
      setEnabling(false)
    }
  }, [suggestion, threadId, root, draft, onSetDraft, onFocusComposer])

  const dismissSuggestion = useCallback((): void => {
    setDismissedDraft(draft.trim())
    setSuggestion(null)
  }, [draft])

  const openExisting = useCallback(async (item: OpenArtifactIntentSuggestion['existingArtifacts'][number]): Promise<void> => {
    if (!hasIpc || !api.openArtifact) return
    const res = await api.openArtifact.open({ urlOrId: item.url, ...(threadId ? { threadId } : {}) })
    if (res.ok) {
      onOpenArtifactSurface(conversationArtifactSurface({
        artifactId: res.artifact.id,
        url: res.artifact.url,
        title: res.artifact.title || item.title,
        viewUrl: res.artifact.viewUrl,
        artifactType: item.type
      }))
    }
  }, [threadId, onOpenArtifactSurface])

  const openArtifactUrl = useCallback(async (href: string, fallbackTitle?: string): Promise<boolean> => {
    if (!hasIpc || !api.openArtifact) return false
    const res = await api.openArtifact.open({ urlOrId: href, ...(threadId ? { threadId } : {}) })
    if (!res.ok) return false
    onOpenArtifactSurface(conversationArtifactSurface({
      artifactId: res.artifact.id,
      url: res.artifact.url,
      title: res.artifact.title || fallbackTitle || '交互产物',
      viewUrl: res.artifact.viewUrl,
      artifactType: res.artifact.type
    }))
    return true
  }, [threadId, onOpenArtifactSurface])

  const matchArtifactUrl = useCallback((href: string): boolean => (
    isOpenArtifactUrl(href, daemonOrigin)
  ), [daemonOrigin])

  const artifactLinkHandler = useMemo(() => (
    interactive && hasIpc && api.openArtifact
      ? { match: matchArtifactUrl, open: openArtifactUrl }
      : undefined
  ), [interactive, matchArtifactUrl, openArtifactUrl])

  const applyWakeToDraft = useCallback((): void => {
    if (!pendingWake) return
    const text = pendingWake.userText?.trim()
      ? `请根据产物「${pendingWake.title}」的批注修改：${pendingWake.userText.trim()}`
      : pendingWake.text
    onSetDraft(text)
    setPendingWake(null)
    onFocusComposer()
  }, [pendingWake, onSetDraft, onFocusComposer])

  const dismissWake = useCallback((): void => {
    setPendingWake(null)
  }, [])

  return {
    threadEnabled,
    enabling,
    suggestion,
    pendingWake,
    acceptSuggestion,
    dismissSuggestion,
    openExisting,
    openArtifactUrl,
    artifactLinkHandler,
    applyWakeToDraft,
    dismissWake,
    suppressNextWake
  }
}
