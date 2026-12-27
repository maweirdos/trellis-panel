import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { DingOutput, DingTalkApi } from '@shared/dingtalk-integration'
import type { FeishuApi, FeishuOutput } from '@shared/feishu-integration'
import type { IntegrationDirectoryId } from '@shared/integration-directory'
import type { ConnectionStatusMeta } from './connection-presentation'
import { feishuBrandLabel, feishuConnectionStatus, feishuConsoleUrl } from './providers/feishu/presentation'

const DINGTALK_CONSOLE_URL = 'https://open-dev.dingtalk.com/fe/app#/corp/robot'
const DINGTALK_ACTIVE_POLL_MS = 6000

export interface MessagingStatusSummary {
  readonly loaded: boolean
  readonly connected: boolean
  readonly count: number
  readonly hasFailure: boolean
  readonly status: ConnectionStatusMeta | null
  readonly identityLabel: string
  readonly consoleUrl: string | null
  readonly overviewMeta: string
}

interface MessagingStoreState {
  readonly feishu: FeishuOutput<'snapshot'> | null
  readonly feishuLoaded: boolean
  readonly dingtalk: DingOutput<'snapshot'> | null
  readonly dingtalkLoaded: boolean
}

let storeState: MessagingStoreState = {
  feishu: null,
  feishuLoaded: false,
  dingtalk: null,
  dingtalkLoaded: false
}

const listeners = new Set<() => void>()
let feishuInFlight: Promise<void> | null = null
let dingtalkInFlight: Promise<void> | null = null

function emit(next: MessagingStoreState): void {
  storeState = next
  listeners.forEach((listener) => listener())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): MessagingStoreState {
  return storeState
}

function readFeishuSnapshotBridge(): Pick<FeishuApi, 'snapshot'> | null {
  const candidate = (window.crux as { feishuWorkspace?: unknown } | undefined)?.feishuWorkspace
  if (!candidate || typeof candidate !== 'object') return null
  return typeof (candidate as Partial<FeishuApi>).snapshot === 'function'
    ? (candidate as Pick<FeishuApi, 'snapshot'>)
    : null
}

function readDingTalkSnapshotBridge(): Pick<DingTalkApi, 'snapshot'> | null {
  const candidate = (window.crux as { dingtalkWorkspace?: unknown } | undefined)?.dingtalkWorkspace
  if (!candidate || typeof candidate !== 'object') return null
  return typeof (candidate as Partial<DingTalkApi>).snapshot === 'function'
    ? (candidate as Pick<DingTalkApi, 'snapshot'>)
    : null
}

/** Lets FeishuWorkspace push its already-fetched snapshot directly for instant Hero/Sidebar/Overview sync without extra IPC. */
export function publishFeishuMessagingSnapshot(snapshot: FeishuOutput<'snapshot'>): void {
  emit({
    ...storeState,
    feishu: snapshot,
    feishuLoaded: true
  })
}

/** Lets DingTalkWorkspace push its already-fetched snapshot directly for instant Hero/Sidebar/Overview sync without extra IPC. */
export function publishDingTalkMessagingSnapshot(snapshot: DingOutput<'snapshot'>): void {
  emit({
    ...storeState,
    dingtalk: snapshot,
    dingtalkLoaded: true
  })
}

async function fetchFeishuSummary(): Promise<void> {
  if (feishuInFlight) return feishuInFlight
  const bridge = readFeishuSnapshotBridge()
  if (!bridge) {
    if (!storeState.feishuLoaded) {
      emit({ ...storeState, feishuLoaded: true })
    }
    return
  }
  feishuInFlight = bridge
    .snapshot({ expectedRoot: null })
    .then((result) => {
      if (result.ok) {
        emit({ ...storeState, feishu: result.data, feishuLoaded: true })
      } else if (result.code !== 'E_BUSY' && !storeState.feishuLoaded) {
        emit({ ...storeState, feishuLoaded: true })
      }
    })
    .catch(() => {
      if (!storeState.feishuLoaded) {
        emit({ ...storeState, feishuLoaded: true })
      }
    })
    .finally(() => {
      feishuInFlight = null
    })
  return feishuInFlight
}

async function fetchDingTalkSummary(): Promise<void> {
  if (dingtalkInFlight) return dingtalkInFlight
  const bridge = readDingTalkSnapshotBridge()
  if (!bridge) {
    if (!storeState.dingtalkLoaded) {
      emit({ ...storeState, dingtalkLoaded: true })
    }
    return
  }
  dingtalkInFlight = bridge
    .snapshot({ expectedRoot: null })
    .then((result) => {
      if (result.ok) {
        emit({ ...storeState, dingtalk: result.data, dingtalkLoaded: true })
      } else if (result.code !== 'E_BUSY' && !storeState.dingtalkLoaded) {
        emit({ ...storeState, dingtalkLoaded: true })
      }
    })
    .catch(() => {
      if (!storeState.dingtalkLoaded) {
        emit({ ...storeState, dingtalkLoaded: true })
      }
    })
    .finally(() => {
      dingtalkInFlight = null
    })
  return dingtalkInFlight
}

function deriveFeishuSummary(snapshot: FeishuOutput<'snapshot'> | null, loaded: boolean): MessagingStatusSummary {
  const organization = snapshot?.organization
  if (!organization) {
    return {
      loaded,
      connected: false,
      count: 0,
      hasFailure: false,
      status: loaded ? { label: '未连接', tone: 'neutral', pulse: 'offline' } : null,
      identityLabel: '',
      consoleUrl: null,
      overviewMeta: ''
    }
  }
  const brandLabel = feishuBrandLabel(organization.brand)
  const identityLabel = `${organization.name} · ${brandLabel}`
  const online = organization.state === 'verified' || organization.state === 'connected'
  const failed = organization.state === 'failed' || organization.state === 'blocked'
  const connecting = organization.state === 'connecting'
  const status: ConnectionStatusMeta = online
    ? { label: '已连接', tone: 'success', pulse: 'online' }
    : connecting
      ? { label: '正在连接', tone: 'warning', pulse: 'reconnecting' }
      : failed
        ? { label: feishuConnectionStatus(organization), tone: 'danger', pulse: 'offline' }
        : { label: '已停用', tone: 'neutral', pulse: 'offline' }
  const linkedName = snapshot.account?.state === 'linked' ? snapshot.account.displayName.trim() : ''
  return {
    loaded: true,
    connected: true,
    count: 1,
    hasFailure: failed,
    status,
    identityLabel,
    consoleUrl: feishuConsoleUrl(organization.brand),
    overviewMeta: linkedName ? `${organization.name} · ${linkedName}` : identityLabel
  }
}

function deriveDingTalkSummary(snapshot: DingOutput<'snapshot'> | null, loaded: boolean): MessagingStatusSummary {
  const activeApps = (snapshot?.apps ?? []).filter((item) => item.state !== 'revoked')
  if (activeApps.length === 0) {
    return {
      loaded,
      connected: false,
      count: 0,
      hasFailure: false,
      status: loaded ? { label: '未连接', tone: 'neutral', pulse: 'offline' } : null,
      identityLabel: '',
      consoleUrl: null,
      overviewMeta: ''
    }
  }
  const verified = activeApps.filter((item) => item.state === 'credentials-verified')
  const degraded = activeApps.filter((item) => item.state === 'degraded')
  const primary = verified[0] ?? activeApps[0]
  const status: ConnectionStatusMeta = verified.length > 0
    ? { label: '已连接', tone: 'success', pulse: 'online' }
    : degraded.length > 0
      ? { label: '连接异常', tone: 'danger', pulse: 'offline' }
      : { label: '待验证', tone: 'warning', pulse: 'reconnecting' }
  const count = activeApps.length
  return {
    loaded: true,
    connected: true,
    count,
    hasFailure: degraded.length > 0,
    status,
    identityLabel: primary.name,
    consoleUrl: DINGTALK_CONSOLE_URL,
    overviewMeta: count > 1 ? `${primary.name} · ${count} 个应用` : primary.name
  }
}

export function useMessagingIntegrationStatus({
  active,
  selected
}: {
  active: boolean
  selected: IntegrationDirectoryId | null
}): {
  feishu: MessagingStatusSummary
  dingtalk: MessagingStatusSummary
  refresh: () => Promise<void>
} {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const prevSelectedRef = useRef<IntegrationDirectoryId | null>(selected)

  const refresh = useCallback(async (): Promise<void> => {
    await Promise.all([fetchFeishuSummary(), fetchDingTalkSummary()])
  }, [])

  useEffect(() => {
    if (!active) return
    void fetchFeishuSummary()
    void fetchDingTalkSummary()
    const onFocus = (): void => {
      if (document.visibilityState !== 'visible') return
      void fetchFeishuSummary()
      void fetchDingTalkSummary()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
    }
  }, [active])

  useEffect(() => {
    const previous = prevSelectedRef.current
    prevSelectedRef.current = selected
    if (!active || previous === selected) return
    if (previous === 'dingtalk' || selected === 'dingtalk') {
      void fetchDingTalkSummary()
    }
    if (previous === 'feishu' || selected === 'feishu') {
      void fetchFeishuSummary()
    }
  }, [active, selected])

  useEffect(() => {
    if (!active || selected !== 'dingtalk') return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchDingTalkSummary()
      }
    }, DINGTALK_ACTIVE_POLL_MS)
    return () => window.clearInterval(timer)
  }, [active, selected])

  const feishu = useMemo(
    () => deriveFeishuSummary(state.feishu, state.feishuLoaded),
    [state.feishu, state.feishuLoaded]
  )
  const dingtalk = useMemo(
    () => deriveDingTalkSummary(state.dingtalk, state.dingtalkLoaded),
    [state.dingtalk, state.dingtalkLoaded]
  )

  return { feishu, dingtalk, refresh }
}
