import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import { CircleAlert, Download, FolderInput, Mic, RefreshCw } from 'lucide-react'
import type { SpeechDownloadSource } from '@shared/speech'
import {
  formatSpeechSize,
  isSystemDefaultDeviceId,
  preferMicrophone,
  preferredMicrophoneId,
  speechLanguageLabel,
} from '@shared/speech-utils'
import { Button, Modal } from '../../my/ui'
import { Select } from '../../components/Select'
import { useApp } from '../../store'
import { useMy } from '../../my/store'
import { listBrowserMicrophones, type BrowserMicrophone } from './browserMicrophones'
import type { SpeechSetupState } from './useComposerSpeech'
import { useSpeechSettings } from './useSpeechSettings'
import '../../pages/settings/voice-settings.css'

export interface VoiceInputSetupModalProps {
  setup: SpeechSetupState & {
    setOpen(open: boolean): void
    download(): Promise<void>
    cancelDownload(): Promise<void>
    linkExisting(): Promise<void>
    retryCatalog(): void
    startRecording(): Promise<void>
  }
}

export function VoiceInputSetupModal({ setup }: VoiceInputSetupModalProps): JSX.Element {
  const { settings, update: updateSpeechSettings } = useSpeechSettings()
  const [microphones, setMicrophones] = useState<BrowserMicrophone[]>([])
  const [loadingMics, setLoadingMics] = useState(false)
  const [micError, setMicError] = useState<string | null>(null)
  const micReqId = useRef(0)

  const refreshMicrophones = useCallback(async () => {
    const id = ++micReqId.current
    setLoadingMics(true)
    try {
      const list = await listBrowserMicrophones()
      if (id !== micReqId.current) return
      setMicrophones(list)
      setMicError(null)
    } catch {
      if (id !== micReqId.current) return
      setMicError('无法列出麦克风设备，系统默认麦克风仍可使用。')
    } finally {
      if (id === micReqId.current) setLoadingMics(false)
    }
  }, [])

  useEffect(() => {
    if (!setup.open || setup.step !== 1) return
    void refreshMicrophones()
    const media = navigator.mediaDevices
    const onChange = () => void refreshMicrophones()
    media?.addEventListener?.('devicechange', onChange)
    return () => media?.removeEventListener?.('devicechange', onChange)
  }, [setup.open, setup.step, refreshMicrophones])

  const openVoiceSettings = () => {
    setup.setOpen(false)
    useMy.getState().setSettingsView('voice')
    useApp.getState().setPage('settings')
  }

  const model = setup.model
  const languageName = setup.language ? speechLanguageLabel(setup.language, 'zh-CN') : null
  const percent =
    setup.progress && setup.progress.total > 0
      ? Math.min(100, Math.round((setup.progress.downloaded / setup.progress.total) * 100))
      : null

  const selectedMicId = preferredMicrophoneId(settings.microphones, microphones)
  const selectedUnavailable = Boolean(
    selectedMicId && !microphones.some((device) => device.deviceId === selectedMicId),
  )
  const micOptions = [
    { value: 'system-default', label: '系统默认' },
    ...(selectedUnavailable
      ? [{ value: `device:${selectedMicId}`, label: '已选麦克风（未连接）' }]
      : []),
    ...microphones
      .filter((device) => !isSystemDefaultDeviceId(device.deviceId))
      .map((device) => ({ value: `device:${device.deviceId}`, label: device.label })),
  ]

  return (
    <Modal
      open={setup.open}
      onClose={() => setup.setOpen(false)}
      width={480}
      placement="center"
      ariaLabel={setup.step === 0 ? '配置语音输入' : '语音输入已就绪'}
    >
      <div className="voice-setup-modal">
        <header className="voice-setup-header">
          <h2>{setup.step === 0 ? '配置语音输入' : '语音输入已就绪'}</h2>
          <p>
            {setup.step === 0
              ? '下载一次本地语音模型即可离线转写，音频仅在本机处理。若电脑已有 Hugging Face 或 Handy 缓存，将自动复用无需重下。'
              : '选择要使用的麦克风，随后即可开始语音听写。'}
          </p>
        </header>

        {setup.step === 0 ? (
          <section className="space-y-3">
            {model ? (
              <div className="voice-setup-card">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="my-item-title truncate text-my-primary">{model.name}</span>
                  <span className="shrink-0 text-my-xs text-my-tertiary tabular-nums">
                    {formatSpeechSize(model.size)}
                  </span>
                </div>
                <p className="voice-model-desc">
                  {model.recommended && languageName
                    ? `已按你的语言（${languageName}）自动推荐。同时包含 1.2 MB 静音检测模型。`
                    : '同时包含 1.2 MB 静音检测模型，用于跳过空白静音段。'}
                </p>

                {setup.downloading && (
                  <div role="status" className="voice-progress-wrap">
                    <div
                      role="progressbar"
                      aria-label="语音模型下载进度"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={percent ?? undefined}
                      className="voice-progress-track"
                    >
                      <div
                        className="voice-progress-fill"
                        style={{ width: `${percent ?? 0}%` }}
                      />
                    </div>
                    <p className="voice-progress-label">
                      {setup.progress?.verifying
                        ? '正在校验 SHA-256 文件完整性…'
                        : percent === null
                          ? '正在连接并检查本机已有缓存…'
                          : `已下载 ${percent}%（${formatSpeechSize(setup.progress?.downloaded ?? 0)} / ${formatSpeechSize(model.size)}）`}
                    </p>
                  </div>
                )}

                {!setup.downloading && (
                  <div className="mt-3 flex items-center justify-between gap-2 border-t border-my-line pt-2.5">
                    <span className="text-my-xs text-my-secondary">下载源</span>
                    <Select<SpeechDownloadSource>
                      size="sm"
                      ariaLabel="模型下载源"
                      value={settings.downloadSource}
                      options={[
                        { value: 'huggingface', label: 'Hugging Face（官方）' },
                        { value: 'hf-mirror', label: 'hf-mirror.com（国内镜像）' },
                      ]}
                      onChange={(downloadSource) => {
                        void updateSpeechSettings({ downloadSource }).catch(() => {})
                      }}
                    />
                  </div>
                )}
              </div>
            ) : !setup.error ? (
              <p role="status" className="text-my-sm text-my-secondary">
                正在读取语音模型清单…
              </p>
            ) : null}

            {setup.error && (
              <p role="alert" className="flex items-start gap-2 text-my-xs text-my-danger-text">
                <CircleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                <span>{setup.error}</span>
              </p>
            )}
          </section>
        ) : (
          <section className="space-y-2">
            <div className="flex items-center gap-2">
              <Select
                size="sm"
                className="flex-1"
                ariaLabel="选择麦克风"
                disabled={loadingMics}
                value={selectedMicId ? `device:${selectedMicId}` : 'system-default'}
                options={micOptions}
                onChange={(value) => {
                  const deviceId = value.startsWith('device:') ? value.slice('device:'.length) : ''
                  const label = microphones.find((d) => d.deviceId === deviceId)?.label ?? ''
                  const next = preferMicrophone(
                    settings.microphones,
                    value === 'system-default' || isSystemDefaultDeviceId(deviceId)
                      ? { kind: 'default' }
                      : { kind: 'device', deviceId, label },
                  )
                  void updateSpeechSettings({ microphones: next }).catch(() => {})
                }}
              />
              <Button
                size="sm"
                variant="outline"
                disabled={loadingMics}
                aria-label="刷新麦克风列表"
                onClick={() => void refreshMicrophones()}
              >
                <RefreshCw size={14} aria-hidden="true" />
              </Button>
            </div>
            {selectedUnavailable && (
              <p className="text-my-xs text-my-danger-text">
                此前选择的麦克风已断开连接，请另选一个设备。
              </p>
            )}
            {micError && (
              <p role="alert" className="text-my-xs text-my-secondary">
                {micError}
              </p>
            )}
          </section>
        )}

        <footer className="voice-setup-footer">
          {setup.step === 0 ? (
            <>
              <div className="voice-setup-footer-group">
                <Button size="sm" variant="ghost" onClick={openVoiceSettings}>
                  {model ? '其他模型' : '前往语音设置'}
                </Button>
                {!setup.downloading && (
                  <Button size="sm" variant="ghost" onClick={() => void setup.linkExisting()}>
                    <FolderInput size={14} aria-hidden="true" />
                    关联已有文件
                  </Button>
                )}
              </div>
              <div className="voice-setup-footer-group">
                {setup.catalogFailed && (
                  <Button size="sm" variant="outline" onClick={setup.retryCatalog}>
                    重新加载
                  </Button>
                )}
                {setup.downloading && (
                  <Button size="sm" variant="outline" onClick={() => void setup.cancelDownload()}>
                    取消下载
                  </Button>
                )}
                {model && (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={setup.downloading || !setup.status?.supported}
                    onClick={() => void setup.download()}
                  >
                    <Download size={14} aria-hidden="true" />
                    {setup.downloading ? '正在下载…' : setup.error ? '重试下载' : '下载模型'}
                  </Button>
                )}
              </div>
            </>
          ) : (
            <>
              <Button size="sm" variant="ghost" onClick={openVoiceSettings}>
                语音设置
              </Button>
              <Button size="sm" variant="primary" onClick={() => void setup.startRecording()}>
                <Mic size={14} aria-hidden="true" />
                开始听写
              </Button>
            </>
          )}
        </footer>
      </div>
    </Modal>
  )
}
