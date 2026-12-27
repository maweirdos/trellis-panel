import { ClipboardPaste, KeyRound, Link2, QrCode, Shield } from 'lucide-react'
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
import { Button, DisclosureGrid, Segmented, useRetainedValue } from '@workspace/controls/ui'

interface PairHostViewProps {
  readonly embedded?: boolean
}

function defaultHostUrlFromLocation(): string {
  if (typeof window === 'undefined') return ''
  const { protocol, hostname, origin } = window.location
  if ((protocol === 'http:' || protocol === 'https:') && hostname && hostname !== 'localhost') {
    return origin
  }
  return ''
}

export function PairHostView({ embedded = false }: PairHostViewProps): JSX.Element {
  const startPairing = useMobileStore((s) => s.startPairing)
  const pendingPairing = useMobileStore((s) => s.pendingPairing)
  const pollPendingPairing = useMobileStore((s) => s.pollPendingPairing)
  const cancelPendingPairing = useMobileStore((s) => s.cancelPendingPairing)

  const [mode, setMode] = useState<'link' | 'manual'>('link')
  const [linkInput, setLinkInput] = useState('')
  const [hostUrlInput, setHostUrlInput] = useState(() => defaultHostUrlFromLocation())
  const [codeInput, setCodeInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [scannerOpen, setScannerOpen] = useState(false)
  const visibleError = useRetainedValue(error)

  const nativeQrAvailable = useMemo(() => canScanNativeQr(), [])
  const webQrAvailable = useMemo(() => canScanWebCameraQr(), [])
  const canScan = nativeQrAvailable || webQrAvailable

  // Poll desktop approval every 2s when waiting in pending_approval state
  useEffect(() => {
    if (!pendingPairing) return
    let stopped = false
    let polling = false
    const timer = window.setInterval(() => {
      if (stopped || polling) return
      polling = true
      void pollPendingPairing()
        .then((status) => {
          if (stopped) return
          if (status === 'pending') {
            setError(null)
          } else if (status === 'rejected') {
            setError('桌面端拒绝配对，请重新扫码')
          } else if (status === 'expired') {
            setError('配对已过期，请重新生成配对码')
          }
        })
        .catch(() => {
          if (!stopped) setError('暂时无法获取配对结果，正在重试')
        })
        .finally(() => { polling = false })
    }, 2000)

    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [pendingPairing, pollPendingPairing])

  const submitParsedPairing = async (raw: string): Promise<void> => {
    const parsed = parsePairingInput(raw)
    if (!parsed) {
      setError('配对链接无效，请核对链接或改用配对码')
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
      await startPairing({
        urls,
        code: parsed.code,
        hostFingerprint: parsed.hostFingerprint,
      })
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
    setScannerOpen(true)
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
      setError('主机地址无效，请核对地址')
      return
    }
    const cleanCode = codeInput.trim()
    if (cleanCode.length < 4) {
      setError('请输入桌面端显示的配对码。')
      return
    }
    setBusy(true)
    try {
      await startPairing({
        urls: [normalized],
        code: cleanCode,
      })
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
        </div>
      )}

      {pendingPairing ? (
        <div className="mobile-card my-decision-enter flex flex-col items-center gap-3 p-5 text-center">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-my-info-subtle text-my-info-text">
            <Shield size={20} aria-hidden="true" />
          </div>
          <div className="my-item-title" role="status">{error || '等待桌面端确认配对'}</div>
          <div
            className="rounded-my-base border border-my-line bg-my-input px-5 py-3 font-mono text-my-lg font-semibold tracking-widest text-my-primary tabular-nums"
            aria-label={`验证码 ${pendingPairing.shortCode}`}
          >
            {pendingPairing.shortCode}
          </div>
          <Button
            variant="outline"
            onClick={() => {
              setError(null)
              cancelPendingPairing()
            }}
          >
            取消等待
          </Button>
        </div>
      ) : (
        <div className="mobile-card flex flex-col gap-3 p-4">
          {canScan && (
            <Button
              variant="primary"
              size="lg"
              disabled={busy}
              className="w-full justify-center"
              onClick={() => void handleScanButton()}
            >
              <QrCode size={17} aria-hidden="true" />
              <span>扫描配对二维码</span>
            </Button>
          )}

          <Segmented value={mode} ariaLabel="配对方式">
            <button
              type="button"
              className="my-segment my-segment-label flex-1"
              disabled={busy}
              aria-pressed={mode === 'link'}
              onClick={() => {
                haptics.impactLight()
                setMode('link')
                setError(null)
              }}
            >
              <Link2 size={13} aria-hidden="true" />
              <span>配对链接</span>
            </button>
            <button
              type="button"
              className="my-segment my-segment-label flex-1"
              disabled={busy}
              aria-pressed={mode === 'manual'}
              onClick={() => {
                haptics.impactLight()
                setMode('manual')
                setError(null)
              }}
            >
              <KeyRound size={13} aria-hidden="true" />
              <span>地址与配对码</span>
            </button>
          </Segmented>

          <div className="mobile-pair-forms">
            <form
              aria-hidden={mode !== 'link'}
              ref={(form) => { if (form) form.inert = mode !== 'link' }}
              className="flex flex-col gap-2.5"
              onSubmit={(e) => {
                e.preventDefault()
                void submitParsedPairing(linkInput)
              }}
            >
              <textarea
                rows={3}
                className="my-input w-full flex-1 resize-none font-mono text-my-xs"
                aria-label="配对链接"
                placeholder="配对链接"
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
                  variant={canScan ? 'soft' : 'primary'}
                  disabled={busy || !linkInput.trim()}
                  className="flex-1 justify-center"
                >
                  {busy ? '配对中…' : '立即连接'}
                </Button>
              </div>
            </form>
            <form
              aria-hidden={mode !== 'manual'}
              ref={(form) => { if (form) form.inert = mode !== 'manual' }}
              className="flex flex-col gap-2.5"
              onSubmit={(e) => void handleManualSubmit(e)}
            >
              <div className="flex flex-col gap-1">
                <label htmlFor="pair-host-url" className="text-my-xs text-my-secondary">
                  桌面主机地址
                </label>
                <input
                  id="pair-host-url"
                  type="url"
                  className="my-input w-full font-mono text-my-xs"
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
                  value={codeInput}
                  onChange={(e) => setCodeInput(e.target.value)}
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                />
              </div>
              <Button
                type="submit"
                variant={canScan ? 'soft' : 'primary'}
                disabled={busy || !hostUrlInput.trim() || !codeInput.trim()}
                className="mt-1 w-full justify-center"
              >
                {busy ? '正在验证并连接…' : '连接桌面主机'}
              </Button>
            </form>
          </div>

          <DisclosureGrid open={Boolean(error)}>
            <div
              role="alert"
              className="rounded-my-base bg-my-danger-subtle px-3 py-2 text-my-xs text-my-danger-text"
            >
              {visibleError}
            </div>
          </DisclosureGrid>
        </div>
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
