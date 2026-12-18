import { Unlink } from 'lucide-react'
import { useState, type JSX } from 'react'
import { endpointKindLabel } from '@mobile/lib/format'
import { isNativeCapacitor } from '@mobile/native/bridge'
import {
  useMobileStore,
  type MobileDensityPref,
  type MobileThemePref,
} from '@mobile/store/mobileStore'
import { HoldToConfirmButton, SecretPeek, Segmented, Switch } from '@workspace/controls/ui'
import { BottomSheet } from './BottomSheet'

const THEME_OPTIONS: ReadonlyArray<{ readonly id: MobileThemePref; readonly label: string }> = [
  { id: 'host', label: '随桌面' },
  { id: 'light', label: '纸白' },
  { id: 'dark', label: '炭黑' },
  { id: 'midnight', label: '曜夜' },
]

const DENSITY_OPTIONS: ReadonlyArray<{ readonly id: MobileDensityPref; readonly label: string }> = [
  { id: 'host', label: '随桌面' },
  { id: 'small', label: '紧凑' },
  { id: 'standard', label: '标准' },
  { id: 'large', label: '舒适' },
]

export function SettingsSheet(): JSX.Element {
  const open = useMobileStore((s) => s.settingsSheetOpen)
  const setOpen = useMobileStore((s) => s.setSettingsSheetOpen)
  const themePref = useMobileStore((s) => s.themePref)
  const densityPref = useMobileStore((s) => s.densityPref)
  const hapticsEnabled = useMobileStore((s) => s.hapticsEnabled)
  const codeFriendlyInput = useMobileStore((s) => s.codeFriendlyInput)
  const deviceName = useMobileStore((s) => s.deviceName)
  const activeHost = useMobileStore((s) => s.activeHost())
  const hostInfo = useMobileStore((s) => s.hostInfo)
  const setThemePref = useMobileStore((s) => s.setThemePref)
  const setDensityPref = useMobileStore((s) => s.setDensityPref)
  const setHapticsEnabledPref = useMobileStore((s) => s.setHapticsEnabledPref)
  const setCodeFriendlyInput = useMobileStore((s) => s.setCodeFriendlyInput)
  const setDeviceName = useMobileStore((s) => s.setDeviceName)
  const unpairHost = useMobileStore((s) => s.unpairHost)

  const [draftName, setDraftName] = useState(deviceName)

  return (
    <BottomSheet
      open={open}
      onClose={() => setOpen(false)}
      title="移动端外观与偏好"
      subtitle={isNativeCapacitor() ? 'Crux Mobile 原生客户端' : 'Crux Mobile Web / PWA'}
    >
      <div className="flex flex-col gap-4">
        {/* Appearance */}
        <section className="flex flex-col gap-2.5">
          <div className="mobile-section-label">主题与界面密度</div>
          <div className="mobile-card flex flex-col gap-3 p-3">
            <div className="flex flex-col gap-1.5">
              <div className="my-item-title">主题外观</div>
              <Segmented value={themePref} size="sm" ariaLabel="选择移动端主题" className="w-full">
                {THEME_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className="my-segment flex-1"
                    aria-pressed={themePref === opt.id}
                    onClick={() => setThemePref(opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </Segmented>
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="my-item-title">文字与密度</div>
              <Segmented value={densityPref} size="sm" ariaLabel="选择界面密度" className="w-full">
                {DENSITY_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className="my-segment flex-1"
                    aria-pressed={densityPref === opt.id}
                    onClick={() => setDensityPref(opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </Segmented>
            </div>
          </div>
        </section>

        {/* Ergonomics */}
        <section className="flex flex-col gap-2">
          <div className="mobile-section-label">操控与输入</div>
          <div className="mobile-card divide-y divide-my-line px-3">
            <div className="flex min-h-[52px] items-center justify-between gap-3 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="my-item-title">触觉反馈</div>
                <div className="my-item-description">审批放行、发送指令与切换标签时提供轻震反馈</div>
              </div>
              <Switch
                checked={hapticsEnabled}
                onChange={setHapticsEnabledPref}
                label="触觉反馈"
              />
            </div>

            <div className="flex min-h-[52px] items-center justify-between gap-3 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="my-item-title">代码友好输入</div>
                <div className="my-item-description">关闭系统自动纠错、首字母大写与智能引号</div>
              </div>
              <Switch
                checked={codeFriendlyInput}
                onChange={setCodeFriendlyInput}
                label="代码友好输入"
              />
            </div>

            <div className="flex flex-col gap-1.5 py-3">
              <label htmlFor="mobile-device-name" className="my-item-title">
                本机设备名称
              </label>
              <input
                id="mobile-device-name"
                type="text"
                className="my-input w-full"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                onBlur={() => setDeviceName(draftName)}
                placeholder="例如：我的 iPhone"
              />
              <div className="my-item-description">下次扫码配对时将显示在桌面端已配对设备列表中</div>
            </div>
          </div>
        </section>

        {/* Host info */}
        {activeHost && (
          <section className="flex flex-col gap-2">
            <div className="mobile-section-label">当前桌面主机</div>
            <div className="mobile-card flex flex-col gap-2.5 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="my-item-title truncate">{activeHost.hostName}</span>
                <span className="mobile-status-pill">
                  {endpointKindLabel(activeHost.endpointKind)}
                </span>
              </div>
              <div className="truncate font-mono text-my-xs text-my-secondary">
                {activeHost.activeUrl}
              </div>
              {activeHost.hostFingerprint && (
                <SecretPeek label="指纹" value={activeHost.hostFingerprint} revealOnAlt={false} />
              )}
              {hostInfo?.appVersion && (
                <div className="text-my-2xs text-my-tertiary tabular-nums">
                  桌面端版本 v{hostInfo.appVersion} · 支持 {activeHost.candidateUrls.length} 条连接地址
                </div>
              )}
              <div className="pt-1">
                <HoldToConfirmButton
                  variant="danger"
                  holdDurationMs={420}
                  confirmHint="长按 0.4s 解除此主机配对"
                  onConfirm={() => {
                    void unpairHost(activeHost.hostId)
                    setOpen(false)
                  }}
                >
                  <Unlink size={14} aria-hidden="true" />
                  <span>长按解除主机配对</span>
                </HoldToConfirmButton>
              </div>
            </div>
          </section>
        )}
      </div>
    </BottomSheet>
  )
}
