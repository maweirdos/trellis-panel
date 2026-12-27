import { ArrowDown, ArrowUp, Mic, Pause, Play, RefreshCw, RotateCcw, Square, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import { Select } from '@/components/Select'
import {
  listAudioInputs,
  requestMicrophone,
  type BrowserMicrophone,
} from '@/conversation-workbench/speech/browserMicrophones'
import workletUrl from '@/conversation-workbench/speech/pcmWorklet.ts?worker&url'
import { Button, DisclosureGrid, useFlipList } from '@/my/ui'
import type { SpeechSettings, SpeechShortcutMode } from '@shared/speech'
import {
  forgetMicrophone,
  microphoneEntryKey,
  moveMicrophone,
  preferredMicrophone,
  preferredMicrophoneId,
  rememberMicrophones,
} from '@shared/speech-utils'
import { PreferenceRow, PreferenceSection } from '@workspace/controls/PreferenceSection'

const LOOPBACK_SECONDS = 10
const WAVE_WEIGHTS = [0.45, 0.72, 0.95, 0.85, 0.62, 1, 0.78, 0.55, 0.88, 0.68, 0.5, 0.38]

function ShortcutPreview({ mode }: { mode: SpeechShortcutMode }): JSX.Element {
  return (
    <span className="voice-shortcut" key={mode}>
      <kbd className="my-kbd">Ctrl</kbd> + <kbd className="my-kbd">Shift</kbd> + <kbd className="my-kbd">D</kbd>
      <span aria-hidden="true" className="voice-shortcut-gestures">
        {mode !== 'hold' && <span className="voice-shortcut-taps"><i /><i /></span>}
        {mode !== 'toggle' && <span className="voice-shortcut-hold"><i /></span>}
      </span>
    </span>
  )
}

function formatTime(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds))
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`
}

function VoiceWaveform({ level }: { level: number }): JSX.Element {
  return (
    <div className="voice-waveform" aria-hidden="true">
      {WAVE_WEIGHTS.map((weight, index) => {
        const scale = Math.max(0.2, Math.min(1, 0.2 + level * weight * 0.8))
        return <span key={index} className="voice-waveform-bar" style={{ transform: `scaleY(${scale})` }} />
      })}
    </div>
  )
}

interface CaptureResources {
  id: string
  stream?: MediaStream
  recorder?: MediaRecorder
  context?: AudioContext
  worklet?: AudioWorkletNode
  timer?: ReturnType<typeof setTimeout>
  elapsedTimer?: ReturnType<typeof setInterval>
  startedAt?: number
}

function MicrophonePlayback({ src, duration }: { src: string; duration: number }): JSX.Element {
  const audioRef = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState(false)
  const [position, setPosition] = useState(0)
  const [failed, setFailed] = useState(false)

  const toggle = async (): Promise<void> => {
    const player = audioRef.current
    if (!player) return
    if (!player.paused) {
      player.pause()
      return
    }
    setFailed(false)
    if (player.ended) player.currentTime = 0
    try {
      await player.play()
    } catch {
      setFailed(true)
    }
  }

  return (
    <>
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={() => setPosition(audioRef.current?.currentTime ?? 0)}
        onError={() => setFailed(true)}
      />
      <Button
        size="sm"
        variant="outline"
        aria-label={playing ? '暂停回放' : '播放录音'}
        onClick={() => void toggle()}
      >
        {playing ? <Pause size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
      </Button>
      {failed ? (
        <p role="alert" className="min-w-0 flex-1 text-my-xs text-my-danger-text">
          无法播放该段录音，请重新录制。
        </p>
      ) : (
        <input
          type="range"
          aria-label="录音回放进度"
          min={0}
          max={Math.max(duration, 0.1)}
          step={0.01}
          value={Math.min(position, duration)}
          disabled={duration <= 0}
          onChange={(event) => {
            const next = Number(event.target.value)
            if (audioRef.current) audioRef.current.currentTime = next
            setPosition(next)
          }}
          className="voice-range"
        />
      )}
      <span className="shrink-0 text-my-xs text-my-tertiary tabular-nums">
        {formatTime(position)} / {formatTime(duration)}
      </span>
    </>
  )
}

export function VoiceMicrophoneSection({
  settings,
  onUpdate,
}: {
  settings: SpeechSettings
  onUpdate: (patch: Partial<SpeechSettings>) => Promise<unknown>
}): JSX.Element {
  const [devices, setDevices] = useState<BrowserMicrophone[]>([])
  const [phase, setPhase] = useState<'idle' | 'starting' | 'recording' | 'ready'>('idle')
  const [recording, setRecording] = useState<{ url: string; duration: number } | null>(null)
  const [testError, setTestError] = useState<string | null>(null)
  const [level, setLevel] = useState(0)
  const [elapsed, setElapsed] = useState(0)
  const captureRef = useRef<CaptureResources | null>(null)
  const urlRef = useRef<string | null>(null)
  const orderRef = useRef(settings.microphones)
  orderRef.current = settings.microphones
  const listRef = useRef<HTMLOListElement>(null)
  useFlipList(listRef, settings.microphones.map(microphoneEntryKey).join('|'), { enabled: settings.microphones.length <= 40 })

  const refreshDevices = useCallback(async () => {
    try {
      const list = await listAudioInputs()
      setDevices(list)
      const next = rememberMicrophones(orderRef.current, list)
      if (JSON.stringify(next) !== JSON.stringify(orderRef.current)) {
        void onUpdate({ microphones: next }).catch(() => {})
      }
    } catch {
      setDevices([])
    }
  }, [onUpdate])

  useEffect(() => {
    void refreshDevices()
    const media = navigator.mediaDevices
    if (!media?.addEventListener) return
    const onChange = () => void refreshDevices()
    media.addEventListener('devicechange', onChange)
    return () => media.removeEventListener('devicechange', onChange)
  }, [refreshDevices])

  const releaseCapture = useCallback(() => {
    const active = captureRef.current
    if (!active) return
    captureRef.current = null
    clearTimeout(active.timer)
    clearInterval(active.elapsedTimer)
    active.worklet?.disconnect()
    active.worklet?.port.close()
    if (active.recorder && active.recorder.state !== 'inactive') active.recorder.stop()
    active.stream?.getTracks().forEach((track) => track.stop())
    void active.context?.close().catch(() => {})
    void window.crux?.speech?.cancel(active.id).catch(() => {})
  }, [])

  const discardRecording = useCallback(() => {
    if (urlRef.current) URL.revokeObjectURL(urlRef.current)
    urlRef.current = null
    setRecording(null)
    setPhase('idle')
  }, [])

  useEffect(() => () => {
    releaseCapture()
    if (urlRef.current) URL.revokeObjectURL(urlRef.current)
  }, [releaseCapture])

  const selectedMicId = preferredMicrophoneId(settings.microphones, devices)
  const inUseKey = microphoneEntryKey(preferredMicrophone(settings.microphones, devices))
  const devicesKnown = devices.some((d) => Boolean(d.deviceId))

  const startTest = async (): Promise<void> => {
    const bridge = window.crux?.speech
    releaseCapture()
    discardRecording()
    setTestError(null)
    setLevel(0)
    setElapsed(0)
    if (
      !bridge ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined' ||
      typeof AudioWorkletNode === 'undefined'
    ) {
      setTestError('当前环境不支持麦克风自测。')
      return
    }
    const id = crypto.randomUUID()
    const active: CaptureResources = { id }
    captureRef.current = active
    setPhase('starting')
    try {
      const granted = await bridge.begin(id, { mode: 'mic-test' })
      if (captureRef.current !== active) return
      if (!granted.ok) {
        releaseCapture()
        setPhase('idle')
        setTestError(granted.error)
        return
      }
      const stream = await requestMicrophone(selectedMicId)
      if (captureRef.current !== active) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }
      active.stream = stream
      void refreshDevices()
      const recorder = new MediaRecorder(stream)
      active.recorder = recorder
      const chunks: Blob[] = []
      recorder.addEventListener('dataavailable', ({ data }) => {
        if (captureRef.current === active && data.size) chunks.push(data)
      })
      recorder.addEventListener('stop', () => {
        if (captureRef.current !== active) return
        const blob = new Blob(chunks, { type: recorder.mimeType })
        const duration =
          active.startedAt === undefined ? 0 : (performance.now() - active.startedAt) / 1000
        releaseCapture()
        setLevel(0)
        if (!blob.size) {
          setTestError('未录到声音，请检查麦克风后重试。')
          setPhase('idle')
          return
        }
        urlRef.current = URL.createObjectURL(blob)
        setRecording({ url: urlRef.current, duration })
        setPhase('ready')
      })
      const onError = () => {
        if (captureRef.current !== active) return
        releaseCapture()
        setLevel(0)
        setTestError('麦克风录音失败，请重试。')
        setPhase('idle')
      }
      recorder.addEventListener('error', onError)
      for (const track of stream.getAudioTracks()) {
        track.addEventListener(
          'ended',
          () => {
            if (captureRef.current !== active) return
            setTestError('麦克风已断开连接。')
            if (recorder.state !== 'inactive') recorder.stop()
          },
          { once: true },
        )
      }
      const context = new AudioContext()
      active.context = context
      await context.audioWorklet.addModule(workletUrl)
      if (captureRef.current !== active) return
      const worklet = new AudioWorkletNode(context, 'crux-pcm-capture', { channelCount: 1 })
      active.worklet = worklet
      worklet.port.onmessage = ({ data }: MessageEvent<Float32Array | number | string>) => {
        if (captureRef.current === active && typeof data === 'number') setLevel(data)
      }
      worklet.onprocessorerror = onError
      context.createMediaStreamSource(stream).connect(worklet)
      worklet.connect(context.destination)
      await context.resume()
      if (captureRef.current !== active) return
      const startedAt = performance.now()
      active.startedAt = startedAt
      active.elapsedTimer = setInterval(() => {
        setElapsed(Math.min(LOOPBACK_SECONDS, Math.floor((performance.now() - startedAt) / 1000)))
      }, 100)
      recorder.start()
      worklet.port.postMessage('start')
      setPhase('recording')
      active.timer = setTimeout(() => {
        if (recorder.state !== 'inactive') recorder.stop()
      }, LOOPBACK_SECONDS * 1000)
    } catch (error) {
      if (captureRef.current !== active) return
      releaseCapture()
      setPhase('idle')
      const name = error instanceof DOMException ? error.name : ''
      setTestError(
        name === 'NotAllowedError'
          ? '请在 Windows 隐私设置中允许桌面应用访问麦克风。'
          : name === 'NotFoundError'
            ? '未检测到可用麦克风。'
            : error instanceof Error
              ? error.message
              : '无法打开麦克风。',
      )
    }
  }

  const cancelTest = (): void => {
    releaseCapture()
    discardRecording()
    setTestError(null)
  }

  return (
    <PreferenceSection id="voice-input" title="输入">
      <PreferenceRow
        label="麦克风优先级"
        detail={
          <ol ref={listRef} className="voice-mic-list" aria-label="麦克风优先级列表">
            {settings.microphones.map((entry, index) => {
              const key = microphoneEntryKey(entry)
              const matched =
                entry.kind === 'device'
                  ? devices.find((candidate) => candidate.deviceId === entry.deviceId)
                  : undefined
              const name =
                entry.kind === 'default' ? '系统默认' : entry.label || matched?.label || '已保存的麦克风'
              const inUse = key === inUseKey
              const offline = entry.kind === 'device' && devicesKnown && !matched
              return (
                <li key={key} className="voice-mic-row" data-flip-id={key}>
                  <span className="voice-mic-rank">{index + 1}</span>
                  <span className="voice-mic-name">{name}</span>
                  {inUse ? (
                    <span className="voice-mic-badge voice-mic-badge--active">当前使用</span>
                  ) : offline ? (
                    <span className="voice-mic-badge voice-mic-badge--offline">未连接</span>
                  ) : null}
                  <span className="voice-mic-actions">
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-disabled={index === 0}
                      className="aria-disabled:opacity-50"
                      aria-label={`上移 ${name}`}
                      onClick={() => {
                        if (index > 0) void onUpdate({ microphones: moveMicrophone(settings.microphones, key, -1) })
                      }}
                    >
                      <ArrowUp size={13} aria-hidden="true" />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-disabled={index === settings.microphones.length - 1}
                      className="aria-disabled:opacity-50"
                      aria-label={`下移 ${name}`}
                      onClick={() => {
                        if (index < settings.microphones.length - 1) void onUpdate({ microphones: moveMicrophone(settings.microphones, key, 1) })
                      }}
                    >
                      <ArrowDown size={13} aria-hidden="true" />
                    </Button>
                    {entry.kind === 'device' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`移除 ${name}`}
                        onClick={() => void onUpdate({ microphones: forgetMicrophone(settings.microphones, key) })}
                      >
                        <X size={13} aria-hidden="true" />
                      </Button>
                    )}
                  </span>
                </li>
              )
            })}
          </ol>
        }
      >
        <Button size="sm" variant="outline" onClick={() => void refreshDevices()}>
          <RefreshCw size={13} aria-hidden="true" />
          刷新设备
        </Button>
      </PreferenceRow>

      <PreferenceRow label="测试麦克风" hint={`本机试录 · ${LOOPBACK_SECONDS} 秒`}>
        {phase === 'recording' || phase === 'starting' ? (
          <Button
            size="sm"
            variant="outline"
            disabled={phase !== 'recording'}
            onClick={() => {
              const rec = captureRef.current?.recorder
              if (rec && rec.state !== 'inactive') rec.stop()
            }}
          >
            <Square size={13} aria-hidden="true" />
            停止录音
          </Button>
        ) : (
          <Button size="sm" variant="outline" onClick={() => void startTest()}>
            {phase === 'ready' ? <RotateCcw size={13} aria-hidden="true" /> : <Mic size={13} aria-hidden="true" />}
            {phase === 'ready' ? '重新录音' : '开始录音'}
          </Button>
        )}
      </PreferenceRow>

      <DisclosureGrid open={Boolean(testError) || phase !== 'idle'}>
        <div className="voice-test-bar">
          {testError ? (
            <p role="alert" className="min-w-0 flex-1 text-my-xs text-my-danger-text">{testError}</p>
          ) : phase === 'starting' ? (
            <span role="status" className="min-w-0 flex-1 text-my-xs text-my-secondary">正在打开麦克风…</span>
          ) : phase === 'recording' ? (
            <>
              <span className="voice-rec-dot" aria-hidden="true" />
              <VoiceWaveform level={level} />
              <span className="ml-auto text-my-xs text-my-tertiary tabular-nums">
                {formatTime(elapsed)} / {formatTime(LOOPBACK_SECONDS)}
              </span>
            </>
          ) : phase === 'ready' && recording ? (
            <MicrophonePlayback key={recording.url} src={recording.url} duration={recording.duration} />
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            aria-label={phase === 'ready' ? '丢弃试录' : '取消麦克风测试'}
            onClick={cancelTest}
          >
            <X size={13} aria-hidden="true" />
          </Button>
        </div>
      </DisclosureGrid>

      <PreferenceRow label="听写快捷键" hint={<ShortcutPreview mode={settings.shortcutMode} />}>
        <Select<SpeechShortcutMode>
          size="sm"
          ariaLabel="听写快捷键模式"
          value={settings.shortcutMode}
          options={[
            { value: 'auto', label: '自动（轻按切换 / 长按松手）' },
            { value: 'hold', label: '按住说话（松开结束）' },
            { value: 'toggle', label: '切换模式（再按结束）' },
          ]}
          onChange={(shortcutMode) => void onUpdate({ shortcutMode })}
        />
      </PreferenceRow>
    </PreferenceSection>
  )
}
