import { CameraOff } from 'lucide-react'
import { useEffect, useRef, useState, type JSX } from 'react'
import { canScanWebCameraQr, haptics } from '@mobile/native/bridge'
import { Button } from '@workspace/controls/ui'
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
  const onDetectedRef = useRef(onDetected)
  onDetectedRef.current = onDetected

  useEffect(() => {
    if (!open) {
      setError(null)
      setStarting(false)
      return
    }
    if (!canScanWebCameraQr()) {
      setError('当前浏览器不支持原生摄像头扫码，请使用系统相机直接扫码打开，或粘贴配对链接。')
      return
    }

    let cancelled = false
    let stream: MediaStream | null = null
    let frameId: number | null = null
    let lastTick = 0

    const start = async (): Promise<void> => {
      setStarting(true)
      setError(null)
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        })
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop())
          return
        }
        const video = videoRef.current
        if (!video) return
        video.srcObject = stream
        await video.play()
        setStarting(false)

        const DetectorCtor = window.BarcodeDetector
        if (!DetectorCtor) {
          setError('无法初始化二维码识别器，请返回粘贴配对链接。')
          return
        }
        const detector = new DetectorCtor({ formats: ['qr_code'] })

        const scanFrame = (now: number): void => {
          if (cancelled) return
          if (now - lastTick >= 220 && video.readyState >= 2) {
            lastTick = now
            void detector
              .detect(video)
              .then((codes) => {
                if (cancelled) return
                const value = codes.find((item) => item.rawValue?.trim())?.rawValue?.trim()
                if (value) {
                  cancelled = true
                  haptics.notificationSuccess()
                  onDetectedRef.current(value)
                }
              })
              .catch(() => undefined)
          }
          frameId = window.requestAnimationFrame(scanFrame)
        }
        frameId = window.requestAnimationFrame(scanFrame)
      } catch {
        if (!cancelled) {
          setStarting(false)
          setError('无法打开摄像头（可能缺少权限或非 HTTPS 环境）。请改用手机系统相机扫码，或粘贴配对链接。')
        }
      }
    }

    void start()

    return () => {
      cancelled = true
      if (frameId !== null) window.cancelAnimationFrame(frameId)
      if (stream) {
        stream.getTracks().forEach((t) => t.stop())
      }
    }
  }, [open])

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="扫描桌面端配对二维码"
      subtitle="将取景框对准 Crux 桌面设置中的二维码"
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
            {starting && (
              <div className="absolute inset-0 flex items-center justify-center bg-my-shell text-my-sm text-my-secondary">
                正在打开摄像头…
              </div>
            )}
          </div>
        )}
        <div className="text-center text-my-xs text-my-tertiary">
          提示：在 iOS / Android 上也可以直接使用系统自带相机扫码，自动跳转打开移动端控制台。
        </div>
      </div>
    </BottomSheet>
  )
}
