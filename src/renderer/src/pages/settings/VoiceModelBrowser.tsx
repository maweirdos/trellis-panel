import {
  ArrowDownUp,
  AudioLines,
  Check,
  Download,
  File as FileIcon,
  FolderOpen,
  Languages,
  LoaderCircle,
  Mic,
  MicOff,
  Star,
  Trash2,
  Unlink,
  X,
} from 'lucide-react'
import { useMemo, useRef, useState, type JSX } from 'react'
import { useComposerSpeech } from '@/conversation-workbench/speech/useComposerSpeech'
import { Button, DisclosureGrid, Dropdown, DropdownDivider, DropdownItem, SearchInput, Tooltip, useFlipList, useRetainedValue } from '@/my/ui'
import type {
  SpeechBenchmarkTier,
  SpeechModelItem,
  SpeechModelSort,
  SpeechRecommendationRole,
  SpeechStatus,
} from '@shared/speech'
import {
  filterSpeechModels,
  formatSpeechSize,
  orderSpeechLanguages,
  preferredSpeechLanguages,
  recommendSpeechModels,
  speechLanguageLabel,
} from '@shared/speech-utils'
import { PreferenceRow } from '@workspace/controls/PreferenceSection'

const SORT_LABELS: Record<SpeechModelSort, string> = {
  recommended: '推荐优先',
  size: '体积最小',
  accuracy: '准确度最高',
  speed: '速度最快',
}

function RecommendationBadge({ role }: { role: SpeechRecommendationRole }): JSX.Element {
  const label = role === 'recommended' ? '推荐' : role === 'faster' ? '更快' : '更准'
  const tip =
    role === 'recommended'
      ? '在当前筛选语言下兼顾准确度与速度的综合推荐。'
      : role === 'faster'
        ? '在当前硬件档位下转写更快的轻量方案。'
        : '错词率更低，适合对准确度要求更高的场景。'
  return (
    <Tooltip label={tip} wrap>
      <span className={`voice-model-tag${role === 'recommended' ? ' voice-model-tag--recommended' : ''}`}>
        <Star size={11} aria-hidden="true" />
        {label}
      </span>
    </Tooltip>
  )
}

function ModelBenchmarkFacts({
  model,
  languages,
  tier,
}: {
  model: SpeechModelItem
  languages: readonly string[]
  tier: SpeechBenchmarkTier | undefined
}): JSX.Element {
  const data = model.benchmark
  const seconds = tier === undefined ? undefined : data?.secondsPer30s[tier]
  const visible = !data
    ? []
    : languages.length
      ? languages
      : [model.languages.find((code) => data.accuracy[code]) ?? model.languages[0]].filter(
          (code): code is string => Boolean(code),
        )

  return (
    <div className="voice-model-facts">
      {visible.map((code) => {
        const score = data?.accuracy[code]
        return (
          <span key={code}>
            {speechLanguageLabel(code, 'zh-CN')}：
            {score ? (
              <>
                <strong>{score.grade}</strong>（{score.errorPercent}% 错词率）
              </>
            ) : (
              '暂无基准'
            )}
          </span>
        )
      })}
      {data && (
        <span>
          速度：
          {seconds == null ? (
            '暂无数据'
          ) : (
            <>
              <strong>{Number(seconds.toFixed(2))} 秒</strong> / 30 秒音频
            </>
          )}
        </span>
      )}
      <span>
        {model.languages.length > 1
          ? `支持 ${model.languages.length} 种语言`
          : speechLanguageLabel(model.languages[0] ?? '', 'zh-CN')}
      </span>
      <span>{formatSpeechSize(model.size)}</span>
    </div>
  )
}

function ActiveModelTestRow({
  model,
  busy,
  canCancel,
  comparisonLanguages,
  recommendation,
  benchmarkTier,
  onDownload,
  onSelect,
  onCancel,
  onDelete,
}: ModelCardProps): JSX.Element {
  const [transcript, setTranscript] = useState<string | null>(null)
  const draftRef = useRef('')
  draftRef.current = transcript ?? ''

  const speech = useComposerSpeech({
    ownerKey: `voice-settings-test:${model.id}`,
    skipCleanup: true,
    readDraft: () => ({
      text: draftRef.current,
      selection: { start: draftRef.current.length, end: draftRef.current.length },
    }),
    commitDraft: (text) => setTranscript(text),
  })

  const recording = speech.state.phase === 'recording'
  const working = speech.state.phase === 'preparing' || speech.state.phase === 'transcribing'
  const result = useRetainedValue(speech.state.error
    ? { error: true, text: speech.state.error }
    : transcript !== null ? { error: false, text: transcript } : null)

  return (
    <ModelCard
      model={model}
      busy={busy}
      canCancel={canCancel}
      comparisonLanguages={comparisonLanguages}
      recommendation={recommendation}
      benchmarkTier={benchmarkTier}
      onDownload={onDownload}
      onSelect={onSelect}
      onCancel={onCancel}
      onDelete={onDelete}
      testControl={
        model.state === 'installed' ? (
          recording ? (
            <>
              <Button size="sm" variant="primary" onClick={() => void speech.stop()}>
                <MicOff size={13} aria-hidden="true" />
                停止并转写
              </Button>
              <Button size="sm" variant="ghost" aria-label="取消试录" onClick={speech.cancel}>
                <X size={13} aria-hidden="true" />
              </Button>
            </>
          ) : working ? (
            <>
              <Button size="sm" variant="outline" aria-busy disabled>
                <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" />
                {speech.state.phase === 'transcribing' ? '转写中…' : '准备中…'}
              </Button>
              <Button size="sm" variant="ghost" aria-label="取消模型测试" onClick={speech.cancel}>
                <X size={13} aria-hidden="true" />
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !speech.available}
              onClick={() => {
                setTranscript(null)
                void speech.start()
              }}
            >
              <Mic size={13} aria-hidden="true" />
              测试模型
            </Button>
          )
        ) : null
      }
    >
      <DisclosureGrid open={Boolean(speech.state.error) || transcript !== null}
        animated={(result?.text.split('\n').length ?? 0) <= 40}>
        <div className="voice-test-transcript">
          <div className="min-w-0 flex-1">
            {result?.error ? (
              <p role="alert" className="text-my-xs text-my-danger-text">
                {result.text}
              </p>
            ) : (
              <p role="status" className="select-text whitespace-pre-wrap break-words text-my-sm text-my-primary">
                {result?.text}
              </p>
            )}
          </div>
          <Button
            size="sm"
            variant="ghost"
            aria-label="关闭模型测试"
            onClick={() => {
              speech.cancel()
              setTranscript(null)
            }}
          >
            <X size={13} aria-hidden="true" />
          </Button>
        </div>
      </DisclosureGrid>
    </ModelCard>
  )
}

interface ModelCardProps {
  model: SpeechModelItem
  busy: boolean
  canCancel: boolean
  comparisonLanguages: readonly string[]
  recommendation?: SpeechRecommendationRole
  benchmarkTier?: SpeechBenchmarkTier
  onDownload: () => void
  onSelect: () => void
  onCancel: () => void
  onDelete: () => void
  testControl?: JSX.Element | null
  children?: JSX.Element | false | null
}

function ModelCard({
  model,
  busy,
  canCancel,
  comparisonLanguages,
  recommendation,
  benchmarkTier,
  onDownload,
  onSelect,
  onCancel,
  onDelete,
  testControl,
  children,
}: ModelCardProps): JSX.Element {
  const downloading = model.state === 'downloading' || model.state === 'verifying'
  const progress = useRetainedValue(downloading ? model : null)
  const percent = progress?.downloaded && progress.size > 0 ? Math.min(100, Math.round((progress.downloaded / progress.size) * 100)) : 0

  return (
    <div className="voice-model-card" data-flip-id={model.id} data-selected={model.active || undefined}>
      <div className="voice-model-card-top">
        <div className="voice-model-copy">
          <div className="voice-model-title-row">
            <span className="voice-model-name">{model.name}</span>
            {recommendation && <RecommendationBadge role={recommendation} />}
            {model.supportsStreaming && (
              <Tooltip label="该模型原生支持流式架构，响应延迟低。">
                <span className="voice-model-tag">
                  <AudioLines size={11} aria-hidden="true" />
                  流式
                </span>
              </Tooltip>
            )}
            {model.supportsTranslation && (
              <Tooltip label="支持将其他语言语音直接翻译输出为英文文本。">
                <span className="voice-model-tag">
                  <Languages size={11} aria-hidden="true" />
                  可译英文
                </span>
              </Tooltip>
            )}
          </div>
          {model.description && <p className="voice-model-desc">{model.description}</p>}
          {model.linkedFrom && (
            <p className="voice-model-linked">
              已复用本机文件：<span className="font-mono">{model.linkedFrom}</span>
            </p>
          )}
          <ModelBenchmarkFacts model={model} languages={comparisonLanguages} tier={benchmarkTier} />
          <DisclosureGrid open={downloading}>
            <div className="voice-progress-wrap">
              <div
                role="progressbar"
                aria-label={`${model.name} 下载进度`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                className="voice-progress-track"
              >
                <div className="voice-progress-fill" style={{ width: `${percent}%` }} />
              </div>
              <p className="voice-progress-label">
                {progress?.state === 'verifying'
                  ? '正在校验模型…'
                  : `已下载 ${percent}%（${formatSpeechSize(progress?.downloaded ?? 0)} / ${formatSpeechSize(model.size)}）`}
              </p>
            </div>
          </DisclosureGrid>
        </div>

        <div className="voice-model-actions">
          {testControl}
          {downloading ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!canCancel}
              aria-label={`取消下载 ${model.name}`}
              onClick={onCancel}
            >
              <X size={13} aria-hidden="true" />
              取消
            </Button>
          ) : model.state === 'downloadable' ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={onDownload}>
              <Download size={13} aria-hidden="true" />
              下载
            </Button>
          ) : model.active ? (
            <Button size="sm" variant="neutral" disabled>
              <Check className="my-check-draw" size={13} aria-hidden="true" />
              已选用
            </Button>
          ) : (
            <Button size="sm" variant="outline" disabled={busy} onClick={onSelect}>
              使用模型
            </Button>
          )}
          {model.state === 'installed' && (
            <Tooltip
              label={
                model.linkedFrom
                  ? '取消关联该文件（不会删除硬盘上的原文件）'
                  : `删除本地模型 ${model.name}`
              }
            >
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                aria-label={model.linkedFrom ? `取消关联 ${model.name}` : `删除 ${model.name}`}
                onClick={onDelete}
              >
                {model.linkedFrom ? <Unlink size={13} aria-hidden="true" /> : <Trash2 size={13} aria-hidden="true" />}
              </Button>
            </Tooltip>
          )}
        </div>
      </div>
      {children}
    </div>
  )
}

export function VoiceModelBrowser({
  status,
  models,
  busy,
  canCancel,
  onDownload,
  onSelect,
  onCancel,
  onDelete,
  onLinkPath,
  onPickPath,
}: {
  status: Extract<SpeechStatus, { supported: true }>
  models: readonly SpeechModelItem[]
  busy: boolean
  canCancel: boolean
  onDownload: (modelId: string) => void
  onSelect: (modelId: string) => void
  onCancel: (modelId: string) => void
  onDelete: (modelId: string) => void
  onLinkPath: (path: string) => Promise<boolean>
  onPickPath: (kind: 'file' | 'directory') => Promise<string | null>
}): JSX.Element {
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState<SpeechModelSort>('recommended')
  const [downloadedOnly, setDownloadedOnly] = useState(false)
  const [existingPath, setExistingPath] = useState('')
  const [languageSearch, setLanguageSearch] = useState('')
  const [preferred] = useState(preferredSpeechLanguages)
  const [selection, setSelection] = useState<string[] | null>(null)

  const supportedLanguages = useMemo(
    () => [...new Set(models.flatMap((model) => model.languages))],
    [models],
  )
  const defaultLang = preferred.find((code) => supportedLanguages.includes(code))
  const selectedLanguages = selection ?? (defaultLang ? [defaultLang] : [])
  const orderedLanguages = useMemo(
    () => orderSpeechLanguages(supportedLanguages, preferred, 'zh-CN'),
    [supportedLanguages, preferred],
  )
  const langNeedle = languageSearch.trim().toLocaleLowerCase()
  const visibleLanguages = orderedLanguages.filter(
    (code) =>
      !langNeedle ||
      code.includes(langNeedle) ||
      speechLanguageLabel(code, 'zh-CN').toLocaleLowerCase().includes(langNeedle),
  )

  const accuracyLanguage = selectedLanguages[0] ?? 'zh'
  const recommendations = useMemo(
    () => recommendSpeechModels(models, selectedLanguages, status.benchmarkTier),
    [models, selectedLanguages, status.benchmarkTier],
  )
  const sortedModels = useMemo(
    () =>
      filterSpeechModels(
        models,
        {
          search,
          languages: selectedLanguages,
          downloadedOnly,
          sort,
          accuracyLanguage,
          benchmarkTier: status.benchmarkTier,
        },
        recommendations,
      ),
    [models, search, selectedLanguages, downloadedOnly, sort, accuracyLanguage, status.benchmarkTier, recommendations],
  )

  const activeModel = models.find((model) => model.active)
  const renderedModels =
    activeModel && !sortedModels.includes(activeModel) ? [activeModel, ...sortedModels] : sortedModels
  const listRef = useRef<HTMLDivElement>(null)
  useFlipList(listRef, renderedModels.map(model => model.id).join('|'), { enabled: renderedModels.length <= 40 })

  const languagesLabel =
    selectedLanguages.length === 0
      ? '全部语言'
      : selectedLanguages.map((code) => speechLanguageLabel(code, 'zh-CN')).join('、')

  const handleLinkSubmit = async (): Promise<void> => {
    const trimmed = existingPath.trim()
    if (!trimmed) return
    const ok = await onLinkPath(trimmed)
    if (ok) setExistingPath('')
  }

  return (
    <PreferenceRow
      label="本地转写模型"
      hint={`Handy · ${status.benchmarkTier === 'cpu' ? 'CPU' : 'GPU 加速'}`}
      detail={
        <>
          <div className="voice-model-toolbar">
            <SearchInput
              size="sm"
              className="voice-model-search"
              value={search}
              onChange={setSearch}
              placeholder="搜索语音模型"
              ariaLabel="搜索语音模型"
            />
            <Dropdown
              align="right"
              trigger={({ open, toggle }) => (
                <Button size="sm" variant="outline" aria-expanded={open} onClick={toggle}>
                  <Languages size={13} aria-hidden="true" />
                  <span className="max-w-[140px] truncate">{languagesLabel}</span>
                </Button>
              )}
            >
              {() => (
                <div className="voice-language-menu">
                  <SearchInput
                    size="sm"
                    autoFocus
                    value={languageSearch}
                    onChange={setLanguageSearch}
                    placeholder="筛选语言…"
                    ariaLabel="筛选语言"
                  />
                  <div className="voice-language-menu-list my-scrollbar">
                    {!langNeedle && (
                      <DropdownItem
                        selected={selectedLanguages.length === 0}
                        onClick={() => setSelection([])}
                      >
                        全部语言
                      </DropdownItem>
                    )}
                    {visibleLanguages.map((code) => {
                      const active = selectedLanguages.includes(code)
                      return (
                        <DropdownItem
                          key={code}
                          selected={active}
                          onClick={() =>
                            setSelection(
                              active
                                ? selectedLanguages.filter((item) => item !== code)
                                : [...selectedLanguages, code],
                            )
                          }
                        >
                          {speechLanguageLabel(code, 'zh-CN')}
                        </DropdownItem>
                      )
                    })}
                    {visibleLanguages.length === 0 && (
                      <p className="px-2 py-1 text-my-xs text-my-tertiary">未找到匹配语言</p>
                    )}
                  </div>
                </div>
              )}
            </Dropdown>

            <Dropdown
              align="right"
              trigger={({ open, toggle }) => (
                <Button size="sm" variant="outline" aria-expanded={open} onClick={toggle}>
                  <ArrowDownUp size={13} aria-hidden="true" />
                  {SORT_LABELS[sort]}
                  {downloadedOnly ? ' · 已下载' : ''}
                </Button>
              )}
            >
              {(close) => (
                <>
                  <div className="my-menu-header">排序方式</div>
                  {(Object.keys(SORT_LABELS) as SpeechModelSort[]).map((value) => (
                    <DropdownItem
                      key={value}
                      selected={sort === value}
                      onClick={() => {
                        setSort(value)
                        close()
                      }}
                    >
                      {value === 'accuracy'
                        ? `${speechLanguageLabel(accuracyLanguage, 'zh-CN')}准确度最高`
                        : SORT_LABELS[value]}
                    </DropdownItem>
                  ))}
                  <DropdownDivider />
                  <DropdownItem
                    selected={downloadedOnly}
                    onClick={() => setDownloadedOnly((prev) => !prev)}
                  >
                    仅看已下载
                  </DropdownItem>
                </>
              )}
            </Dropdown>
          </div>

          <div
            ref={listRef}
            className="voice-model-list my-scrollbar"
            role="region"
            aria-label="语音模型列表"
          >
            {sortedModels.length === 0 && (
              <p role="status" className="px-3 py-4 text-my-sm text-my-tertiary">{models.length ? '没有匹配的模型' : '暂无可用模型'}</p>
            )}
            {renderedModels.map((model) => {
              const cardProps: ModelCardProps = {
                model,
                busy,
                canCancel,
                comparisonLanguages: selectedLanguages,
                recommendation: recommendations.get(model.id),
                benchmarkTier: status.benchmarkTier,
                onDownload: () => onDownload(model.id),
                onSelect: () => onSelect(model.id),
                onCancel: () => onCancel(model.id),
                onDelete: () => onDelete(model.id),
              }
              return model.active ? (
                <ActiveModelTestRow key={model.id} {...cardProps} />
              ) : (
                <ModelCard key={model.id} {...cardProps} />
              )
            })}
          </div>

          <form
            className="voice-link-form"
            onSubmit={(event) => {
              event.preventDefault()
              void handleLinkSubmit()
            }}
          >
            <input
              type="text"
              className="my-input font-mono"
              value={existingPath}
              onChange={(event) => setExistingPath(event.target.value)}
              placeholder=".gguf 文件或目录路径"
              aria-label="已有本地模型文件或目录路径"
            />
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                void onPickPath('file').then((picked) => {
                  if (picked) setExistingPath(picked)
                })
              }}
            >
              <FileIcon size={13} aria-hidden="true" />
              选文件
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                void onPickPath('directory').then((picked) => {
                  if (picked) setExistingPath(picked)
                })
              }}
            >
              <FolderOpen size={13} aria-hidden="true" />
              选目录
            </Button>
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={busy || !existingPath.trim()}
            >
              关联使用
            </Button>
          </form>
        </>
      }
    >
      {models.length > 0 && <span className="text-my-xs text-my-tertiary tabular-nums">
        已安装 {models.filter((m) => m.state === 'installed').length} / {models.length}
      </span>}
    </PreferenceRow>
  )
}
