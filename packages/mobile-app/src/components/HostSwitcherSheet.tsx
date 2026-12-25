import { Check, Laptop, Plus, RefreshCw, Unlink } from 'lucide-react'
import type { JSX } from 'react'
import { endpointKindLabel, latencySignalLevel } from '@mobile/lib/format'
import { haptics } from '@mobile/native/bridge'
import { useMobileStore } from '@mobile/store/mobileStore'
import { Button, HoldToConfirmButton, SignalMeter } from '@workspace/controls/ui'
import { BottomSheet } from './BottomSheet'

export function HostSwitcherSheet(): JSX.Element {
  const open = useMobileStore((s) => s.hostSheetOpen)
  const setOpen = useMobileStore((s) => s.setHostSheetOpen)
  const setPairSheetOpen = useMobileStore((s) => s.setPairSheetOpen)
  const hosts = useMobileStore((s) => s.hosts)
  const activeHostId = useMobileStore((s) => s.activeHostId)
  const wsState = useMobileStore((s) => s.wsState)
  const latencyMs = useMobileStore((s) => s.latencyMs)
  const selectHost = useMobileStore((s) => s.selectHost)
  const unpairHost = useMobileStore((s) => s.unpairHost)
  const reconnectNow = useMobileStore((s) => s.reconnectNow)

  return (
    <BottomSheet
      open={open}
      onClose={() => setOpen(false)}
      title="已配对桌面主机"
      subtitle="单手快速切换开发机，自动在 LAN / Tailnet 线路间容灾"
      footer={
        <div className="flex items-center justify-between gap-2 pb-1">
          <Button
            variant="outline"
            onClick={() => {
              haptics.impactLight()
              reconnectNow()
              setOpen(false)
            }}
          >
            <RefreshCw size={14} aria-hidden="true" />
            <span>立即重连</span>
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              haptics.impactLight()
              setOpen(false)
              setPairSheetOpen(true)
            }}
          >
            <Plus size={15} aria-hidden="true" />
            <span>添加桌面主机</span>
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-2.5">
        {hosts.map((host) => {
          const isActive = host.hostId === activeHostId
          const connected = isActive && wsState === 'connected'
          const rtt = isActive ? latencyMs ?? host.lastLatencyMs : host.lastLatencyMs
          const signalLevel = latencySignalLevel(rtt, isActive ? connected : true)
          const signalTone = !isActive
            ? 'neutral'
            : connected
              ? signalLevel >= 2
                ? 'success'
                : 'warning'
              : 'danger'

          return (
            <div key={host.hostId} className="mobile-card p-3">
              <div className="flex items-start gap-2.5">
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
                  onClick={() => selectHost(host.hostId)}
                >
                  <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-my-base bg-my-layer-3 text-my-secondary">
                    <Laptop size={16} aria-hidden="true" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="my-item-title truncate">{host.hostName}</span>
                      {isActive && (
                        <Check size={14} className="shrink-0 text-my-primary" aria-hidden="true" />
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span className="mobile-status-pill">
                        {endpointKindLabel(host.endpointKind)}
                      </span>
                      <span className="inline-flex items-center gap-1 text-my-2xs text-my-tertiary tabular-nums">
                        <SignalMeter level={signalLevel} tone={signalTone} />
                        <span>
                          {isActive
                            ? connected
                              ? rtt != null
                                ? `${rtt} ms`
                                : '已连接'
                              : wsState === 'revoked'
                                ? '已撤销'
                                : '重连中'
                            : `${host.candidateUrls.length} 条线路`}
                        </span>
                      </span>
                    </div>
                    <div className="mt-1 truncate font-mono text-my-2xs text-my-tertiary">
                      {host.activeUrl}
                    </div>
                  </div>
                </button>

                <HoldToConfirmButton
                  variant="ghost"
                  size="sm"
                  holdDurationMs={420}
                  confirmHint="长按 0.4s 解除此主机配对"
                  onConfirm={() => void unpairHost(host.hostId)}
                >
                  <Unlink size={14} aria-hidden="true" />
                  <span>解绑</span>
                </HoldToConfirmButton>
              </div>
            </div>
          )
        })}
      </div>
    </BottomSheet>
  )
}
