import { useEffect, useRef, useState } from 'react'
import { api, hasIpc } from '@/api'
import { useInteractionSignal } from '@/utils/interaction-scope'
import type {
  InstanceProbeResult,
  OnboardingProbeResult,
  ProviderId
} from '@shared/integrations'
import { isValidHttpUrl } from './helpers'

export function useOnboardingProbe(options: {
  providerId: ProviderId
  deployment?: 'hosted' | 'self-managed'
  baseUrl?: string
  enabled: boolean
}) {
  const signal = useInteractionSignal()
  const [probe, setProbe] = useState<OnboardingProbeResult | null>(null)
  const [probing, setProbing] = useState(false)
  const initialBaseRef = useRef(options.baseUrl)

  useEffect(() => {
    if (!options.enabled || !hasIpc || typeof api.integrations?.probeOnboarding !== 'function') {
      setProbe(null)
      setProbing(false)
      return
    }
    let cancelled = false
    const onAbort = (): void => { cancelled = true }
    signal?.addEventListener('abort', onAbort, { once: true })
    setProbing(true)
    void api.integrations
      .probeOnboarding({
        providerId: options.providerId,
        ...(options.deployment ? { deployment: options.deployment } : {}),
        ...(initialBaseRef.current?.trim() ? { baseUrl: initialBaseRef.current.trim() } : {})
      })
      .then((result) => {
        if (!cancelled && result.ok) setProbe(result.data)
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setProbing(false)
      })
    return () => {
      cancelled = true
      signal?.removeEventListener('abort', onAbort)
    }
  }, [options.providerId, options.deployment, options.enabled, signal])

  return { probe, probing }
}

/** Debounced remote instance probe (e.g. Jira URL-first Cloud vs Server/DC detection). */
export function useInstanceProbe(options: {
  providerId: ProviderId
  baseUrl: string
  enabled: boolean
  delayMs?: number
}) {
  const signal = useInteractionSignal()
  const [result, setResult] = useState<InstanceProbeResult | null>(null)
  const [probing, setProbing] = useState(false)
  const seqRef = useRef(0)

  useEffect(() => {
    const trimmed = options.baseUrl.trim()
    if (
      !options.enabled ||
      !isValidHttpUrl(trimmed) ||
      !hasIpc ||
      typeof api.integrations?.probeInstance !== 'function'
    ) {
      seqRef.current++
      setResult(null)
      setProbing(false)
      return
    }
    const seq = ++seqRef.current
    let cancelled = false
    const onAbort = (): void => { cancelled = true }
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = window.setTimeout(() => {
      if (cancelled || seq !== seqRef.current) return
      setProbing(true)
      void api.integrations
        .probeInstance({ providerId: options.providerId, baseUrl: trimmed })
        .then((reply) => {
          if (!cancelled && seq === seqRef.current && reply.ok) setResult(reply.data)
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled && seq === seqRef.current) setProbing(false)
        })
    }, options.delayMs ?? 320)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }, [options.providerId, options.baseUrl, options.enabled, options.delayMs, signal])

  return { result, probing }
}
