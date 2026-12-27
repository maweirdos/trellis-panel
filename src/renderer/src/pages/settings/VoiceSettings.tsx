import './voice-settings.css'
import { ChevronRight, Plus, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import { Select } from '@/components/Select'
import { useSpeechSettings } from '@/conversation-workbench/speech/useSpeechSettings'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { Button, DisclosureGrid, EmptyState, LazyStage, Switch } from '@/my/ui'
import { useApp } from '@/store'
import {
  DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
  type SpeechAcceleration,
  type SpeechCustomWordEntry,
  type SpeechDownloadProgressEvent,
  type SpeechDownloadSource,
  type SpeechModelItem,
  type SpeechModelUnloadTimeout,
  type SpeechSettings,
  type SpeechStatus,
} from '@shared/speech'
import { effectiveSpeechLanguage, normalizeSpeechTerm, speechLanguageLabel } from '@shared/speech-utils'
import { PreferenceRow, PreferenceSection } from '@workspace/controls/PreferenceSection'
import { VoiceMicrophoneSection } from './VoiceMicrophoneSection'
import { VoiceModelBrowser } from './VoiceModelBrowser'

function VoiceDisclosure({ label, children }: { label: string; children: JSX.Element[] }): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div className="preference-disclosure">
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="inline-flex cursor-pointer items-center gap-1 text-left text-my-xs font-medium text-my-secondary transition-colors hover:text-my-primary">
        <ChevronRight size={12} className="my-disclosure-chevron" data-open={open} />
        <span>{label}</span>
      </button>
      <DisclosureGrid open={open}>{children}</DisclosureGrid>
    </div>
  )
}

const UNLOAD_OPTIONS: Array<{ value: SpeechModelUnloadTimeout; label: string }> = [
  { value: 'never', label: '从不卸载（常驻内存）' },
  { value: 'immediately', label: '转写完成后立即卸载' },
  { value: 'min_2', label: '空闲 2 分钟后卸载' },
  { value: 'min_5', label: '空闲 5 分钟后卸载' },
  { value: 'min_10', label: '空闲 10 分钟后卸载' },
  { value: 'min_15', label: '空闲 15 分钟后卸载' },
  { value: 'hour_1', label: '空闲 1 小时后卸载' },
]

function DictionaryEditor({
  words,
  onChange,
}: {
  words: readonly SpeechCustomWordEntry[]
  onChange: (next: SpeechCustomWordEntry[]) => void
}): JSX.Element {
  const [termDraft, setTermDraft] = useState('')
  const [aliasDraft, setAliasDraft] = useState<{ term: string; value: string } | null>(null)
  const existingKeys = new Set(
    words.flatMap(({ term, aliases }) => [term, ...aliases].map((item) => item.toLocaleLowerCase())),
  )
  const seen = new Set(existingKeys)
  const newTerms = termDraft
    .split(/[,\n，]/)
    .map(normalizeSpeechTerm)
    .filter((term) => {
      const key = term.toLocaleLowerCase()
      if (!key || seen.has(key)) return false
      seen.add(key)
      return true
    })
  const canAdd =
    newTerms.length > 0 &&
    newTerms.every((term) => term.length <= 50) &&
    words.length + newTerms.length <= 100

  const addTerms = (): void => {
    if (!canAdd) return
    onChange([...words, ...newTerms.map((term) => ({ term, aliases: [] }))])
    setTermDraft('')
  }

  const addAlias = (): void => {
    if (!aliasDraft) return
    const value = normalizeSpeechTerm(aliasDraft.value)
    if (!value || value.length > 50 || existingKeys.has(value.toLocaleLowerCase())) return
    onChange(
      words.map((entry) =>
        entry.term === aliasDraft.term && entry.aliases.length < 8
          ? { term: entry.term, aliases: [...entry.aliases, value] }
          : entry,
      ),
    )
    setAliasDraft(null)
  }

  return (
    <div>
      <div className="voice-dict-input-row">
        <input
          type="text"
          className="my-input"
          value={termDraft}
          maxLength={2000}
          placeholder="词条"
          aria-label="添加个人词典词条"
          onChange={(event) => setTermDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key !== 'Enter') return
            event.preventDefault()
            addTerms()
          }}
        />
        <Button size="sm" variant="outline" disabled={!canAdd} onClick={addTerms}>
          <Plus size={13} aria-hidden="true" />
          添加
        </Button>
      </div>
      {words.length > 0 && (
        <ul className="voice-dict-list" aria-label="个人词典词条列表">
          {words.map(({ term, aliases }) => (
            <li key={term} className="voice-dict-chip">
              <span className="font-medium">{term}</span>
              {aliases.length > 0 && (
                <span className="voice-dict-aliases">← {aliases.join('、')}</span>
              )}
              {aliasDraft?.term === term ? (
                <input
                  autoFocus
                  type="text"
                  className="my-input voice-dict-alias-input"
                  value={aliasDraft.value}
                  maxLength={50}
                  placeholder="常见误识别写法"
                  aria-label={`为 ${term} 添加误写别名`}
                  onChange={(event) => setAliasDraft({ term, value: event.target.value })}
                  onBlur={() => setAliasDraft(null)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return
                    if (event.key === 'Escape') setAliasDraft(null)
                    if (event.key !== 'Enter') return
                    event.preventDefault()
                    addAlias()
                  }}
                />
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={aliases.length >= 8}
                  aria-label={`为 ${term} 添加误写别名`}
                  onClick={() => setAliasDraft({ term, value: '' })}
                >
                  别名
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                aria-label={`移除词条 ${term}`}
                onClick={() => onChange(words.filter((entry) => entry.term !== term))}
              >
                <X size={12} aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function VoiceSettings(): JSX.Element {
  const bridge = window.crux?.speech
  const appSettings = useApp((s) => s.settings)
  const setPage = useApp((s) => s.setPage)
  const pushToast = useApp((s) => s.pushToast)
  const { settings, update } = useSpeechSettings()

  const [status, setStatus] = useState<SpeechStatus | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const readGeneration = useRef(0)
  const [models, setModels] = useState<SpeechModelItem[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [requestedDownload, setRequestedDownload] = useState<string | null>(null)
  const mountedRef = useRef(true)

  const refresh = useCallback(async () => {
    if (!bridge) return
    const generation = ++readGeneration.current
    setReadError(null)
    const [statusRes, modelsRes] = await Promise.allSettled([bridge.status(), bridge.models()])
    if (!mountedRef.current || generation !== readGeneration.current) return
    if (statusRes.status === 'fulfilled' && statusRes.value.ok) setStatus(statusRes.value.status)
    if (modelsRes.status === 'fulfilled' && modelsRes.value.ok) setModels(modelsRes.value.models)
    const errors = [statusRes, modelsRes].flatMap(result => {
      if (result.status === 'rejected') return [String(result.reason)]
      return result.value.ok ? [] : [result.value.error]
    })
    if (errors.length) setReadError(errors.join('\n'))
  }, [bridge])

  useEffect(() => {
    mountedRef.current = true
    void refresh()
    if (!bridge) return () => { mountedRef.current = false }
    const unsubscribe = bridge.onProgress((event: SpeechDownloadProgressEvent) => {
      if (!mountedRef.current) return
      if (event.phase === 'downloading' || event.phase === 'verifying') {
        setModels((prev) =>
          prev && prev.map((item) =>
            item.id === event.modelId
              ? { ...item, state: event.phase === 'verifying' ? 'verifying' : 'downloading', downloaded: event.downloaded }
              : item,
          ),
        )
      } else {
        void refresh()
      }
    })
    return () => {
      mountedRef.current = false
      unsubscribe()
    }
  }, [bridge, refresh])

  const handleUpdate = useCallback(
    async (patch: Partial<SpeechSettings>) => {
      try {
        await update(patch)
        await refresh()
      } catch (error) {
        pushToast({
          kind: 'error',
          title: '语音设置保存失败',
          body: error instanceof Error ? error.message : String(error),
        })
      }
    },
    [pushToast, refresh, update],
  )

  const runModelAction = async (
    label: string,
    task: () => Promise<{ ok: boolean; error?: string; models?: SpeechModelItem[]; status?: SpeechStatus }>,
    downloadId?: string,
  ): Promise<boolean> => {
    if (!bridge) return false
    if (downloadId) setRequestedDownload(downloadId)
    else setBusy(true)
    try {
      const res = await task()
      if (!mountedRef.current) return false
      if (!res.ok) {
        pushToast({ kind: 'error', title: label, body: res.error || '请稍后重试。' })
        await refresh()
        return false
      }
      readGeneration.current++
      setReadError(null)
      if (res.models) setModels(res.models)
      if (res.status) setStatus(res.status)
      else await refresh()
      return true
    } catch (error) {
      if (mountedRef.current) {
        pushToast({
          kind: 'error',
          title: label,
          body: error instanceof Error ? error.message : String(error),
        })
      }
      return false
    } finally {
      if (mountedRef.current) {
        if (downloadId) setRequestedDownload(null)
        else setBusy(false)
      }
    }
  }

  if (!bridge) {
    return (
      <div className="preferences-page">
        <EmptyState title="本地语音不可用" />
      </div>
    )
  }

  const supported = status?.supported ? status : null
  const isDownloading =
    requestedDownload !== null ||
    Boolean(models?.some((model) => model.state === 'downloading' || model.state === 'verifying'))
  const controlsDisabled = busy || isDownloading

  const modelLanguages = supported?.languages ?? []
  const resolvedLang = supported
    ? effectiveSpeechLanguage(
        { languages: modelLanguages, supportsLanguageDetection: supported.supportsLanguageDetection },
        settings.language,
      )
    : settings.language
  const langUnavailable = settings.language !== 'auto' && settings.language !== resolvedLang
  const sortedModelLanguages = [...modelLanguages].sort((a, b) =>
    speechLanguageLabel(a, 'zh-CN').localeCompare(speechLanguageLabel(b, 'zh-CN'), 'zh-CN'),
  )
  const languageOptions = [
    {
      value: 'auto',
      label:
        resolvedLang !== 'auto'
          ? `自动（${speechLanguageLabel(resolvedLang, 'zh-CN')}）`
          : '自动检测',
    },
    ...(langUnavailable
      ? [
          {
            value: settings.language,
            label: `${speechLanguageLabel(settings.language, 'zh-CN')}（当前模型不支持）`,
            disabled: true,
          },
        ]
      : []),
    ...sortedModelLanguages.map((code) => ({
      value: code,
      label: speechLanguageLabel(code, 'zh-CN'),
    })),
  ]

  const accelerationOptions: Array<{ value: SpeechAcceleration; label: string }> = [
    { value: 'auto', label: '自动（优先使用 GPU）' },
    { value: 'cpu', label: '仅 CPU' },
    ...(supported?.gpuDevices.map((device) => ({
      value: `gpu:${device.id}` as SpeechAcceleration,
      label: device.name,
    })) ?? []),
  ]

  const aiEnabled = Boolean(appSettings?.ai?.enabled && appSettings?.ai?.model)
  const aiModelSummary = aiEnabled
    ? `${appSettings?.ai?.model}`
    : '未启用应用内 AI 模型'

  return (
    <div className="preferences-page">
      <VoiceMicrophoneSection settings={settings} onUpdate={handleUpdate} />

      <PreferenceSection id="voice-transcription" title="转写与模型">
        {readError !== null && <FeedbackNotice variant="bar-compact" title="语音引擎或模型读取失败" description={readError}
          actions={<Button size="sm" variant="outline" onClick={() => void refresh()}>重试</Button>} />}
        <LazyStage layout="flow" loading={!status && readError === null} label="正在读取语音引擎" animateOnlyAfterLoad>
        {status && (!status.supported ? (
          <PreferenceRow label="本地转写不可用" hint={status.reason}>
            <span className="text-my-xs text-my-tertiary">未就绪</span>
          </PreferenceRow>
        ) : (
          <>
            <PreferenceRow label="识别语言" hint={status.model}>
              <Select
                size="sm"
                ariaLabel="识别语言"
                disabled={!supported}
                value={settings.language}
                options={languageOptions}
                onChange={(language) => void handleUpdate({ language })}
              />
            </PreferenceRow>

            {supported?.supportsTranslation && (
              <PreferenceRow label="翻译为英文">
                <Switch
                  label="翻译为英文"
                  checked={settings.translateToEnglish}
                  onChange={(translateToEnglish) => void handleUpdate({ translateToEnglish })}
                />
              </PreferenceRow>
            )}

            <PreferenceRow label="静音过滤">
              <Switch
                label="启用静音过滤"
                checked={settings.silenceFiltering}
                onChange={(silenceFiltering) => void handleUpdate({ silenceFiltering })}
              />
            </PreferenceRow>

            <PreferenceRow label="去除语气词">
              <Switch
                label="去除语气词"
                checked={settings.removeFillerWords}
                onChange={(removeFillerWords) => void handleUpdate({ removeFillerWords })}
              />
            </PreferenceRow>

            {supported && models && (
              <VoiceModelBrowser
                status={supported}
                models={models.map((item) =>
                  item.id === requestedDownload && item.state === 'downloadable'
                    ? { ...item, state: 'downloading', downloaded: 0 }
                    : item,
                )}
                busy={controlsDisabled}
                canCancel={!busy}
                onDownload={(modelId) =>
                  void runModelAction('模型下载失败', () => bridge.downloadModel(modelId), modelId)
                }
                onSelect={(modelId) =>
                  void runModelAction('切换模型失败', () => bridge.selectModel(modelId))
                }
                onCancel={(modelId) =>
                  void runModelAction('取消下载失败', () => bridge.cancelDownload(modelId))
                }
                onDelete={(modelId) =>
                  void runModelAction('删除模型失败', () => bridge.removeModel(modelId))
                }
                onLinkPath={async (path) => {
                  const ok = await runModelAction('关联本地模型失败', async () => {
                    const res = await bridge.linkModels(path)
                    if (res.ok && res.linked.length > 0) {
                      pushToast({
                        kind: 'success',
                        title: `已关联 ${res.linked.length} 个本地语音模型`,
                      })
                    }
                    return res
                  })
                  return ok
                }}
                onPickPath={async (kind) => {
                  const res = await bridge.pickModelPath(kind).catch(() => null)
                  return res?.ok ? res.path : null
                }}
              />
            )}

            {supported && (
              <VoiceDisclosure label="高级选项">
                <PreferenceRow label="硬件加速">
                  <Select<SpeechAcceleration>
                    size="sm"
                    ariaLabel="转写硬件加速"
                    disabled={controlsDisabled}
                    value={supported.acceleration}
                    options={accelerationOptions}
                    onChange={(acceleration) => void handleUpdate({ acceleration })}
                  />
                </PreferenceRow>
                <PreferenceRow label="模型空闲卸载">
                  <Select<SpeechModelUnloadTimeout>
                    size="sm"
                    ariaLabel="模型空闲卸载时间"
                    disabled={controlsDisabled}
                    value={supported.modelUnloadTimeout}
                    options={UNLOAD_OPTIONS}
                    onChange={(modelUnloadTimeout) => void handleUpdate({ modelUnloadTimeout })}
                  />
                </PreferenceRow>
                <PreferenceRow label="模型下载源">
                  <Select<SpeechDownloadSource>
                    size="sm"
                    ariaLabel="模型下载源"
                    disabled={controlsDisabled}
                    value={settings.downloadSource}
                    options={[
                      { value: 'huggingface', label: 'Hugging Face（官方）' },
                      { value: 'hf-mirror', label: 'hf-mirror.com（国内镜像）' },
                    ]}
                    onChange={(downloadSource) => void handleUpdate({ downloadSource })}
                  />
                </PreferenceRow>
              </VoiceDisclosure>
            )}
          </>
        ))}
        </LazyStage>
      </PreferenceSection>

      <PreferenceSection id="voice-dictionary" title="词典">
        <PreferenceRow
          label="个人词典"
          detail={
            <DictionaryEditor
              words={settings.customWords}
              onChange={(customWords) => void handleUpdate({ customWords })}
            />
          }
        >
          <span className="text-my-xs text-my-tertiary tabular-nums">
            {settings.customWords.length} / 100
          </span>
        </PreferenceRow>
      </PreferenceSection>

      <PreferenceSection id="voice-cleanup" title="转写整理">
        <PreferenceRow
          label="智能整理转写结果"
          // craft-ok: risk 用户启用整理前需知晓模型会收到光标附近的草稿。
          hint="开启后会把转写文本和光标附近的草稿发给当前模型。"
        >
          <Switch
            label="智能整理转写结果"
            checked={settings.postProcessingEnabled}
            onChange={(postProcessingEnabled) => void handleUpdate({ postProcessingEnabled })}
          />
        </PreferenceRow>

        <DisclosureGrid open={settings.postProcessingEnabled}>
            <PreferenceRow label="整理使用模型">
              <span className="text-my-xs text-my-secondary">{aiModelSummary}</span>
              <Button size="sm" variant="outline" onClick={() => setPage('models')}>
                配置模型
              </Button>
            </PreferenceRow>

            <PreferenceRow label="整理指令">
              <Select<'default' | 'custom'>
                size="sm"
                ariaLabel="转写整理指令模式"
                value={settings.postProcessingPrompt.mode}
                options={[
                  { value: 'default', label: '内置默认' },
                  { value: 'custom', label: '自定义' },
                ]}
                onChange={(mode) =>
                  void handleUpdate({
                    postProcessingPrompt: {
                      mode,
                      customInstructions:
                        mode === 'custom' && !settings.postProcessingPrompt.customInstructions.trim()
                          ? DEFAULT_SPEECH_POST_PROCESSING_PROMPT
                          : settings.postProcessingPrompt.customInstructions,
                    },
                  })
                }
              />
            </PreferenceRow>

            <DisclosureGrid open={settings.postProcessingPrompt.mode === 'custom'}>
              <textarea
                className="my-input voice-cleanup-textarea"
                aria-label="自定义转写整理指令"
                maxLength={10_000}
                value={settings.postProcessingPrompt.customInstructions}
                onChange={(event) =>
                  void handleUpdate({
                    postProcessingPrompt: {
                      mode: 'custom',
                      customInstructions: event.target.value,
                    },
                  })
                }
              />
            </DisclosureGrid>

            <PreferenceRow label="纠错提示词" htmlFor="voice-correction-cue">
              <input
                id="voice-correction-cue"
                type="text"
                key={settings.correctionWord}
                defaultValue={settings.correctionWord}
                maxLength={50}
                placeholder="不对 / sorry"
                className="my-input"
                onBlur={(event) => {
                  const next = event.target.value.trim()
                  if (next !== settings.correctionWord) void handleUpdate({ correctionWord: next })
                }}
              />
            </PreferenceRow>
        </DisclosureGrid>
      </PreferenceSection>
    </div>
  )
}
