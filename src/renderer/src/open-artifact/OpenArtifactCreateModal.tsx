import './open-artifact.css'
import { BarChart3, Check, ChevronRight, Clapperboard, FileText, Globe, Layers, LayoutGrid, Palette, Presentation, Table2 } from 'lucide-react'
import { useState, type JSX } from 'react'
import { api } from '@/api'
import { Button, DisclosureGrid, LoadingState, Modal } from '@/my/ui'
import {
  OPEN_ARTIFACT_TYPE_CATALOG,
  type OpenArtifactBuiltinTypeId,
  type OpenArtifactViewTarget
} from '@shared/open-artifact'

const ICON_BY_TYPE: Record<OpenArtifactBuiltinTypeId, typeof FileText> = {
  docs: FileText,
  slides: Presentation,
  whiteboard: LayoutGrid,
  design: Globe,
  'design-system': Palette,
  sheets: Table2,
  data: BarChart3,
  motion: Clapperboard,
  page: Layers
}

const DEFAULT_TITLE_BY_TYPE: Record<string, string> = {
  docs: '未命名活文档',
  slides: '未命名演示文稿',
  whiteboard: '未命名协同白板',
  design: '未命名网页设计',
  'design-system': '未命名设计系统',
  sheets: '未命名电子表格',
  data: '未命名数据看板',
  motion: '未命名动态演示',
  page: '未命名交互页'
}

export function OpenArtifactCreateModal({
  initialType = 'design',
  onClose,
  onCreated
}: {
  readonly initialType?: OpenArtifactBuiltinTypeId
  readonly onClose: () => void
  readonly onCreated: (artifact: OpenArtifactViewTarget) => void
}): JSX.Element {
  const [selectedType, setSelectedType] = useState<OpenArtifactBuiltinTypeId>(initialType)
  const [title, setTitle] = useState('')
  const [showExtended, setShowExtended] = useState(!OPEN_ARTIFACT_TYPE_CATALOG.find((item) => item.id === initialType)?.core)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const coreTypes = OPEN_ARTIFACT_TYPE_CATALOG.filter((item) => item.core)
  const extendedTypes = OPEN_ARTIFACT_TYPE_CATALOG.filter((item) => !item.core)
  const selectedExtended = extendedTypes.find(item => item.id === selectedType)
  const typeOption = (item: typeof OPEN_ARTIFACT_TYPE_CATALOG[number]): JSX.Element => {
    const Icon = ICON_BY_TYPE[item.id]
    const selected = item.id === selectedType
    return (
      <button key={item.id} type="button" role="radio" aria-checked={selected}
        className="oa-type-card" onClick={() => setSelectedType(item.id)}>
        <span className="oa-type-icon-tile" aria-hidden="true"><Icon size={15} /></span>
        <span className="my-item-title">{item.label}</span>
        <Check size={14} className={`ml-auto shrink-0 ${selected ? 'my-check-draw' : 'invisible'}`} aria-hidden="true" />
      </button>
    )
  }

  const submit = async (): Promise<void> => {
    if (!api.openArtifact || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      const resolvedTitle = title.trim() || DEFAULT_TITLE_BY_TYPE[selectedType] || '未命名产物'
      const result = await api.openArtifact.create({
        type: selectedType,
        title: resolvedTitle,
        location: 'home'
      })
      if (!result.ok) {
        setError(result.error)
        return
      }
      onCreated(result.artifact)
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建产物失败')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal open placement="center" onClose={onClose} ariaLabel="新建交互产物" width="min(640px, calc(100vw - 32px))">
      <div className="my-modal-content my-scrollbar flex flex-col gap-4">
        <h2 className="m-0 text-my-md font-medium text-my-primary">新建交互产物</h2>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="oa-create-title" className="pl-0.5 text-my-xs font-medium text-my-secondary">
            产物名称
          </label>
          <input
            id="oa-create-title"
            type="text"
            className="my-input"
            value={title}
            placeholder={DEFAULT_TITLE_BY_TYPE[selectedType] ?? '输入产物名称'}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void submit()
              }
            }}
            autoFocus
          />
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="pl-0.5 text-my-xs font-medium text-my-secondary">选择产物类型</span>
            <Button size="sm" variant="ghost" className="shrink-0" aria-expanded={showExtended} onClick={() => setShowExtended(prev => !prev)}>
              <ChevronRight size={12} className="my-disclosure-chevron" data-open={showExtended} />
              更多类型
            </Button>
          </div>
          <div role="radiogroup" aria-label="产物类型">
            <div className="oa-create-grid">
              {coreTypes.map(typeOption)}
              {!showExtended && selectedExtended && typeOption(selectedExtended)}
            </div>
            <DisclosureGrid open={showExtended}>
              <div className="oa-create-grid pt-2.5">
                {extendedTypes.map(item => !showExtended && item === selectedExtended
                  ? <span key={item.id} aria-hidden="true" />
                  : typeOption(item))}
              </div>
            </DisclosureGrid>
          </div>
        </div>

        {error && (
          <div className="rounded-my-base border border-my-danger-strong bg-my-danger-subtle px-3 py-2 text-my-xs text-my-danger-primary" role="alert">
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          {submitting && <LoadingState delayed layout="inline" label="正在创建" />}
          <Button type="button" size="sm" variant="ghost" disabled={submitting} onClick={onClose}>
            取消
          </Button>
          <Button type="button" size="sm" variant="primary" disabled={submitting} onClick={() => void submit()}>
            创建并打开
          </Button>
        </div>
      </div>
    </Modal>
  )
}
