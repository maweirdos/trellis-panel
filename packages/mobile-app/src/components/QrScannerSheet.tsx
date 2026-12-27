import { CameraOff } from 'lucide-react'
import { useEffect, useRef, useState, type JSX } from 'react'
import { canScanWebCameraQr, haptics } from '@mobile/native/bridge'
import { usePresence } from '@workspace/controls/presence'
import { Button, PageLoading } from '@workspace/controls/ui'
import { BottomSheet } from './BottomSheet'

interface QrScannerSheetProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly onDetected: (rawText: string) => void
}

export function QrScannerSheet({ open, onClose, onDetected }: QrScannerSheetProps): JSX.Element {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const loading = usePresence(starting && open)
  const onDetectedRef = useRef(onDetected)
  onDetectedRef.current = onDetected

  useEffect(() => {
    if (!open) {
      setError(null)
      setStarting(false)
      return
    }
    if (!canScanWebCameraQr()) {
      setError('相机不可用，请粘贴配对链接')
      return
    }

    let cancelled = false
    let stream: MediaStream | null = null
    let frameId: number | null = null
    let lastTick = 0

    const stop = (): void => {
      cancelled = true
      if (frameId !== null) window.cancelAnimationFrame(frameId)
      stream?.getTracks().forEach((track) => track.stop())
      stream = null
    }

    const start = async (): Promise<void> => {
      setStarting(true)
      setError(null)
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        })
        if (cancelled) {
          stop()
          return
        }
        const video = videoRef.current
        if (!video) {
          stop()
          setStarting(false)
          setError('相机预览不可用，请重新扫码')
          return
        }
        video.srcObject = stream
        await video.play()
        if (cancelled) return
        setStarting(false)

        const DetectorCtor = window.BarcodeDetector
        if (!DetectorCtor) {
          stop()
          setError('扫码不可用，请粘贴配对链接')
          return
        }
        const detector = new DetectorCtor({ formats: ['qr_code'] })

        const scanFrame = async (now: number): Promise<void> => {
          if (cancelled) return
          if (now - lastTick >= 220 && video.readyState >= 2) {
            lastTick = now
            try {
              const codes = await detector.detect(video)
              if (cancelled) return
              const value = codes.find((item) => item.rawValue?.trim())?.rawValue?.trim()
              if (value) {
                stop()
                haptics.notificationSuccess()
                onDetectedRef.current(value)
                return
              }
            } catch {
              if (cancelled) return
              stop()
              setError('扫码失败，请重试或粘贴配对链接')
              return
            }
          }
          frameId = window.requestAnimationFrame(scanFrame)
        }
        frameId = window.requestAnimationFrame(scanFrame)
      } catch {
        if (!cancelled) {
          setStarting(false)
          stop()
          setError('无法打开相机，请检查权限或粘贴配对链接')
        }
      }
    }

    void start()

    return stop
  }, [open])

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="扫描桌面端配对二维码"
    >
      <div className="flex flex-col gap-3">
        {error ? (
          <div className="mobile-card flex flex-col items-center gap-3 p-5 text-center">
            <CameraOff size={24} className="text-my-tertiary" aria-hidden="true" />
            <div className="text-my-sm text-my-secondary">{error}</div>
            <Button variant="outline" onClick={onClose}>
              返回手动输入
            </Button>
          </div>
        ) : (
          <div className="relative overflow-hidden rounded-my-base border border-my-line bg-my-input">
            <video
              ref={videoRef}
              playsInline
              muted
              className="aspect-square w-full object-cover"
            />
            {loading.mounted && (
              <div
                className="my-lazy-stage-loading"
                data-state={loading.state === 'closing' ? 'exiting' : 'open'}
                aria-hidden={loading.state === 'closing' || undefined}
              >
                <PageLoading label="正在打开相机" />
              </div>
            )}
          </div>
        )}
      </div>
    </BottomSheet>
  )
}
