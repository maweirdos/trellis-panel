import { CheckCircle2, ClipboardPaste, Link2, Loader2, QrCode, ShieldCheck } from 'lucide-react'
import { useEffect, useMemo, useState, type FormEvent, type JSX } from 'react'
import { BrandMark } from '@mobile/components/BrandMark'
import { QrScannerSheet } from '@mobile/components/QrScannerSheet'
import {
  canScanNativeQr,
  canScanWebCameraQr,
  haptics,
  normalizeBaseUrl,
  parsePairingInput,
  scanNativeQrCode,
} from '@mobile/native/bridge'
import { useMobileStore } from '@mobile/store/mobileStore'
import { Button } from '@workspace/controls/ui'

interface PairHostViewProps {
  readonly embedded?: boolean
  readonly onPaired?: () => void
}

function defaultHostUrlFromLocation(): string {
  if (typeof window === 'undefined') return ''
  const { protocol, hostname, origin } = window.location
  if ((protocol === 'http:' || protocol === 'https:') && hostname && hostname !== 'localhost') {
    return origin
  }
  return ''
}

export function PairHostView({ embedded = false, onPaired }: PairHostViewProps): JSX.Element {
  const startPairing = useMobileStore((s) => s.startPairing)
  const pendingPairing = useMobileStore((s) => s.pendingPairing)
  const pollPendingPairing = useMobileStore((s) => s.pollPendingPairing)
  const cancelPendingPairing = useMobileStore((s) => s.cancelPendingPairing)
  const pushToast = useMobileStore((s) => s.pushToast)

  const [mode, setMode] = useState<'link' | 'manual'>('link')
  const [linkInput, setLinkInput] = useState('')
  const [hostUrlInput, setHostUrlInput] = useState(() => defaultHostUrlFromLocation())
  const [codeInput, setCodeInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [scannerOpen, setScannerOpen] = useState(false)

  const nativeQrAvailable = useMemo(() => canScanNativeQr(), [])
  const webQrAvailable = useMemo(() => canScanWebCameraQr(), [])

  // Poll desktop approval every 2s when waiting in pending_approval state
  useEffect(() => {
    if (!pendingPairing) return
    let stopped = false
    const timer = window.setInterval(() => {
      if (stopped) return
      void pollPendingPairing()
        .then((status) => {
          if (stopped) return
          if (status === 'approved') {
            onPaired?.()
          } else if (status === 'rejected') {
            setError('桌面端已拒绝此次配对请求，请重新扫码或确认后重试。')
          } else if (status === 'expired') {
            setError('配对请求已过期，请在桌面端重新生成配对二维码。')
          }
        })
        .catch(() => undefined)
    }, 2000)

    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [pendingPairing, pollPendingPairing, onPaired])

  const submitParsedPairing = async (raw: string): Promise<void> => {
    const parsed = parsePairingInput(raw)
    if (!parsed) {
      setError('未能识别配对链接，请粘贴桌面端复制的完整链接（包含 #pair?code=...），或切换手动输入。')
      return
    }
    const urls =
      parsed.candidateUrls.length > 0
        ? parsed.candidateUrls
        : defaultHostUrlFromLocation()
          ? [defaultHostUrlFromLocation()]
          : []
    if (urls.length === 0) {
      setMode('manual')
      setCodeInput(parsed.code)
      setError('链接中缺少主机地址，请补充桌面主机地址后继续。')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const outcome = await startPairing({
        urls,
        code: parsed.code,
        hostFingerprint: parsed.hostFingerprint,
      })
      if (outcome === 'paired') {
        onPaired?.()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '配对失败，请确认主机在同一局域网或 Tailnet 中。')
    } finally {
      setBusy(false)
    }
  }

  const handleScanButton = async (): Promise<void> => {
    haptics.impactLight()
    setError(null)
    if (nativeQrAvailable) {
      try {
        const scanned = await scanNativeQrCode()
        if (scanned) {
          setLinkInput(scanned)
          await submitParsedPairing(scanned)
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : '调用相机扫码失败，请粘贴配对链接。')
      }
      return
    }
    if (webQrAvailable) {
      setScannerOpen(true)
      return
    }
    pushToast('info', '可直接用手机系统相机扫描桌面二维码打开，或在此粘贴配对链接')
  }

  const handlePasteFromClipboard = async (): Promise<void> => {
    haptics.impactLight()
    setError(null)
    try {
      const text = await navigator.clipboard.readText()
      if (!text.trim()) {
        setError('剪贴板为空，请先在桌面端复制配对链接。')
        return
      }
      setLinkInput(text.trim())
      if (parsePairingInput(text.trim())) {
        await submitParsedPairing(text.trim())
      }
    } catch {
      setError('浏览器未授予剪贴板读取权限，请长按输入框手动粘贴。')
    }
  }

  const handleManualSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    setError(null)
    const normalized = normalizeBaseUrl(hostUrlInput)
    if (!normalized) {
      setError('请输入合法的桌面主机地址，例如 http://192.168.1.20:39610')
      return
    }
    const cleanCode = codeInput.trim()
    if (cleanCode.length < 4) {
      setError('请输入桌面端显示的配对码。')
      return
    }
    setBusy(true)
    try {
      const outcome = await startPairing({
        urls: [normalized],
        code: cleanCode,
      })
      if (outcome === 'paired') {
        onPaired?.()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '配对失败，请核对地址与配对码。')
    } finally {
      setBusy(false)
    }
  }

  const content = (
    <div className="mx-auto flex w-full max-w-[440px] flex-col gap-4">
      {!embedded && (
        <div className="flex flex-col items-center gap-2 pt-6 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-my-base border border-my-line bg-my-panel shadow-sm">
            <BrandMark compact size={24} className="text-my-primary" />
          </div>
          <h1 className="m-0 text-my-lg font-semibold text-my-primary">连接 Crux 桌面工作台</h1>
          <p className="m-0 text-my-xs text-my-secondary">
            实时同步对话流、远程审批高危命令与查看代码变更
          </p>
        </div>
      )}

      {/* Pending desktop approval waiting screen */}
      {pendingPairing ? (
        <div className="mobile-card flex flex-col items-center gap-3 p-5 text-center">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-my-info-subtle text-my-info-text">
            <ShieldCheck size={20} aria-hidden="true" />
          </div>
          <div className="my-item-title">等待桌面端确认配对</div>
          <div className="my-item-description">
            请在 Crux 桌面设置「移动操控」中核对以下 6 位验证码并点击批准：
          </div>
          <div className="rounded-my-base border border-my-line bg-my-input px-5 py-3 font-mono text-my-lg font-semibold tracking-widest text-my-primary tabular-nums">
            {pendingPairing.shortCode}
          </div>
          <div className="flex items-center gap-1.5 text-my-xs text-my-tertiary">
            <Loader2 size={13} className="animate-spin" aria-hidden="true" />
            <span>正在轮询桌面确认结果…</span>
          </div>
          <Button variant="outline" onClick={cancelPendingPairing}>
            取消等待
          </Button>
        </div>
      ) : (
        <>
          {/* Quick QR + mode toggle */}
          <div className="mobile-card flex flex-col gap-3 p-4">
            <Button
              variant="primary"
              size="lg"
              disabled={busy}
              className="w-full justify-center"
              onClick={() => void handleScanButton()}
            >
              <QrCode size={17} aria-hidden="true" />
              <span>{nativeQrAvailable || webQrAvailable ? '扫描桌面配对二维码' : '使用系统相机扫码连接'}</span>
            </Button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                className="mobile-filter-chip flex-1 justify-center"
                aria-pressed={mode === 'link'}
                onClick={() => {
                  haptics.impactLight()
                  setMode('link')
                  setError(null)
                }}
              >
                <Link2 size={13} aria-hidden="true" />
                <span>粘贴配对链接</span>
              </button>
              <button
                type="button"
                className="mobile-filter-chip flex-1 justify-center"
                aria-pressed={mode === 'manual'}
                onClick={() => {
                  haptics.impactLight()
                  setMode('manual')
                  setError(null)
                }}
              >
                <CheckCircle2 size={13} aria-hidden="true" />
                <span>地址与配对码</span>
              </button>
            </div>

            {mode === 'link' ? (
              <form
                className="flex flex-col gap-2.5"
                onSubmit={(e) => {
                  e.preventDefault()
                  void submitParsedPairing(linkInput)
                }}
              >
                <textarea
                  rows={3}
                  className="my-input w-full resize-none font-mono text-my-xs"
                  placeholder="粘贴桌面端复制的配对链接（http://.../#pair?code=... 或 crux-mobile://pair?...）"
                  value={linkInput}
                  onChange={(e) => setLinkInput(e.target.value)}
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                />
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    disabled={busy}
                    className="flex-1 justify-center"
                    onClick={() => void handlePasteFromClipboard()}
                  >
                    <ClipboardPaste size={14} aria-hidden="true" />
                    <span>读取剪贴板</span>
                  </Button>
                  <Button
                    type="submit"
                    variant="soft"
                    disabled={busy || !linkInput.trim()}
                    className="flex-1 justify-center"
                  >
                    {busy ? '配对中…' : '立即连接'}
                  </Button>
                </div>
              </form>
            ) : (
              <form className="flex flex-col gap-2.5" onSubmit={(e) => void handleManualSubmit(e)}>
                <div className="flex flex-col gap-1">
                  <label htmlFor="pair-host-url" className="text-my-xs text-my-secondary">
                    桌面主机地址
                  </label>
                  <input
                    id="pair-host-url"
                    type="url"
                    className="my-input w-full font-mono text-my-xs"
                    placeholder="http://192.168.1.20:39610"
                    value={hostUrlInput}
                    onChange={(e) => setHostUrlInput(e.target.value)}
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor="pair-short-code" className="text-my-xs text-my-secondary">
                    一次性配对码
                  </label>
                  <input
                    id="pair-short-code"
                    type="text"
                    className="my-input w-full font-mono text-my-sm tracking-wider"
                    placeholder="输入桌面端显示的配对码"
                    value={codeInput}
                    onChange={(e) => setCodeInput(e.target.value)}
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                  />
                </div>
                <Button
                  type="submit"
                  variant="soft"
                  disabled={busy || !hostUrlInput.trim() || !codeInput.trim()}
                  className="mt-1 w-full justify-center"
                >
                  {busy ? '正在验证并连接…' : '连接桌面主机'}
                </Button>
              </form>
            )}

            {error && (
              <div
                role="alert"
                className="rounded-my-base bg-my-danger-subtle px-3 py-2 text-my-xs text-my-danger-text"
              >
                {error}
              </div>
            )}
          </div>

          <div className="rounded-my-base border border-my-line bg-my-layer-1 px-3.5 py-2.5 text-my-xs text-my-tertiary">
            请在桌面端打开「设置 → 移动操控 / 远程连接」，开启移动网关并点击「生成配对二维码」。凭据仅通过本地局域网或您的私有网络直接传输，不经第三方中转。
          </div>
        </>
      )}

      <QrScannerSheet
        open={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onDetected={(raw) => {
          setScannerOpen(false)
          setLinkInput(raw)
          void submitParsedPairing(raw)
        }}
      />
    </div>
  )

  if (embedded) return content

  return (
    <div className="mobile-scroll-pane flex flex-col justify-start px-4 pb-8 pt-2">{content}</div>
  )
}
