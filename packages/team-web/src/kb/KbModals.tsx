import { ChevronDown, FileUp, Trash2, Upload, X } from 'lucide-react'
import { useEffect, useRef, useState, type JSX } from 'react'
import { documentMaterialKinds, type DocumentMaterialKind } from '@shared/contracts/document-material'
import {
  KB_V2_SUPPORTED_EXTENSIONS,
  type KbCollection,
  type KbDocument,
  type KbScope,
  type KbVisibility
} from '@shared/kb-v2'
import {
  fileToKbUploadItem,
  kbAdoptDocumentToTask,
  kbCreateCollection,
  kbCreateNote,
  kbListProjectTasks,
  kbUpdateCollection,
  kbUploadDocuments,
  type KbProjectTaskSummary,
  type KbRequestContext
} from '@team-web/api'
import { digest } from '@team-web/client'
import {
  TEAM_MAX_DOCUMENT_BYTES,
  teamMaterialVersionSchema,
  type TeamMaterialVersion,
  type TeamProject,
  type TeamPublishedDocument
} from '@team-web/contracts'
import { useWrite } from '@team-web/hooks'
import { kindName, visibilityName } from '@team-web/ui'
import { Button, Dropdown, DropdownItem, Modal, Segmented } from '@workspace/controls/ui'
import { formatBytes, truncateMiddle } from './kb-helpers'

/* ---------------- 新建 / 重命名合集 ---------------- */

export function CollectionModal({
  open,
  editing,
  ctx,
  onClose,
  onDone
}: {
  open: boolean
  editing: KbCollection | null
  ctx: KbRequestContext
  onClose: () => void
  onDone: (collection: KbCollection) => void
}): JSX.Element {
  const [name, setName] = useState('')
  const [scope, setScope] = useState<KbScope>('team')
  const [visibility, setVisibility] = useState<KbVisibility>('project')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setName(editing?.name ?? '')
    setScope(editing?.scope ?? 'team')
    setVisibility(editing?.visibility ?? 'project')
    setError('')
  }, [open, editing])

  const submit = async (): Promise<void> => {
    const trimmed = name.trim()
    if (!trimmed || busy) return
    setBusy(true)
    setError('')
    try {
      const res = editing
        ? await kbUpdateCollection(ctx, editing.id, { name: trimmed, visibility })
        : await kbCreateCollection(ctx, { name: trimmed, scope, visibility })
      onDone(res.collection)
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} placement="center" width={420} ariaLabel={editing ? '重命名合集' : '新建合集'}>
      <div className="flex flex-col">
        <header className="flex items-center justify-between border-b border-my-line px-5 py-3.5">
          <h2 className="text-my-md font-semibold">{editing ? '重命名合集' : '新建合集'}</h2>
          <button type="button" className="my-icon-control" aria-label="关闭" onClick={onClose}>
            <X size={15} aria-hidden="true" />
          </button>
        </header>
        <div className="space-y-4 px-5 py-4">
          <div className="flex flex-col gap-1.5">
            <span className="text-my-xs text-my-secondary">名称</span>
            <input
              className="my-input"
              autoFocus
              maxLength={80}
              value={name}
              placeholder="合集名称"
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void submit()
                }
              }}
            />
          </div>

          {!editing && (
            <div className="flex flex-col items-start gap-1.5">
              <span className="block text-my-xs text-my-secondary">归属范围</span>
              <Segmented value={scope} size="sm" ariaLabel="合集范围">
                {(['team', 'project', 'personal'] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    className="my-segment my-segment-label"
                    aria-pressed={scope === s}
                    onClick={() => setScope(s)}
                  >
                    {s === 'team' ? '团队' : s === 'project' ? '项目' : '个人'}
                  </button>
                ))}
              </Segmented>
            </div>
          )}

          <div className="flex flex-col items-start gap-1.5">
            <span className="block text-my-xs text-my-secondary">可见范围</span>
            <Segmented value={visibility} size="sm" ariaLabel="可见范围">
              {(['personal', 'project', 'team'] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  className="my-segment my-segment-label"
                  aria-pressed={visibility === v}
                  onClick={() => setVisibility(v)}
                >
                  {v === 'personal' ? '仅自己' : v === 'project' ? '工作区' : '团队'}
                </button>
              ))}
            </Segmented>
          </div>

          {error && <p role="alert" className="text-my-xs text-my-danger-text">{error}</p>}
        </div>
        <footer className="flex justify-end gap-2 border-t border-my-line px-5 py-3">
          <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" size="sm" disabled={busy || !name.trim()} onClick={() => void submit()}>
            {busy ? '保存中…' : '保存'}
          </Button>
        </footer>
      </div>
    </Modal>
  )
}

/* ---------------- 新建 Markdown 笔记 ---------------- */

export function CreateNoteModal({
  open,
  collections,
  defaultCollectionId,
  ctx,
  onClose,
  onDone
}: {
  open: boolean
  collections: KbCollection[]
  defaultCollectionId: string
  ctx: KbRequestContext
  onClose: () => void
  onDone: (doc: KbDocument) => void
}): JSX.Element {
  const writableCollections = collections.filter((c) => !c.readonly)
  const [collectionId, setCollectionId] = useState('')
  const [title, setTitle] = useState('')
  const [tagsRaw, setTagsRaw] = useState('')
  const [visibility, setVisibility] = useState<KbVisibility>('project')
  const [content, setContent] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    const validDefault =
      defaultCollectionId && writableCollections.some((c) => c.id === defaultCollectionId)
        ? defaultCollectionId
        : writableCollections[0]?.id ?? ''
    setCollectionId(validDefault)
    setTitle('')
    setTagsRaw('')
    setVisibility('project')
    setContent('')
    setError('')
  }, [open, defaultCollectionId, collections])

  const selectedCol = writableCollections.find((c) => c.id === collectionId)

  const submit = async (): Promise<void> => {
    if (!title.trim() || !content.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      let targetCollectionId = collectionId
      if (!targetCollectionId) {
        const created = await kbCreateCollection(ctx, {
          name: '默认知识库',
          scope: 'team',
          visibility: 'project'
        })
        targetCollectionId = created.collection.id
      }
      const tags = tagsRaw
        .split(/[,，\s]+/)
        .map((t) => t.trim())
        .filter(Boolean)
      const res = await kbCreateNote(ctx, {
        collectionId: targetCollectionId,
        title: title.trim(),
        content,
        tags: tags.length ? tags : undefined,
        visibility
      })
      onDone(res.document)
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} placement="center" width={580} ariaLabel="新建笔记">
      <div className="flex max-h-[var(--my-modal-max-height)] flex-col">
        <header className="flex shrink-0 items-center justify-between border-b border-my-line px-5 py-3.5">
          <h2 className="text-my-md font-semibold">新建笔记</h2>
          <button type="button" className="my-icon-control" aria-label="关闭" onClick={onClose}>
            <X size={15} aria-hidden="true" />
          </button>
        </header>
        <div className="my-scrollbar min-h-0 space-y-3.5 overflow-y-auto px-5 py-4">
          <div className="flex flex-col gap-1.5">
            <span className="text-my-xs text-my-secondary">标题</span>
            <input
              className="my-input"
              autoFocus
              maxLength={200}
              value={title}
              placeholder="笔记标题"
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <span className="text-my-xs text-my-secondary">合集</span>
              <Dropdown
                disabled={!writableCollections.length}
                trigger={({ open: menuOpen, toggle }) => (
                  <button
                    type="button"
                    disabled={!writableCollections.length}
                    className="my-select-trigger my-select-trigger-sm"
                    aria-expanded={menuOpen}
                    onClick={toggle}
                  >
                    <span className="my-select-value truncate">
                      {selectedCol?.name ?? '默认知识库'}
                    </span>
                    <ChevronDown size={13} className="my-select-chevron shrink-0" aria-hidden="true" />
                  </button>
                )}
              >
                {(close) => (
                  <>
                    {writableCollections.map((col) => (
                      <DropdownItem
                        key={col.id}
                        selected={col.id === collectionId}
                        onClick={() => {
                          setCollectionId(col.id)
                          close()
                        }}
                      >
                        {col.name}
                      </DropdownItem>
                    ))}
                  </>
                )}
              </Dropdown>
            </div>

            <div className="flex flex-col items-start gap-1.5">
              <span className="block text-my-xs text-my-secondary">可见范围</span>
              <Segmented value={visibility} size="sm" ariaLabel="可见范围">
                {(['personal', 'project', 'team'] as const).map((v) => (
                  <button
                    key={v}
                    type="button"
                    className="my-segment my-segment-label"
                    aria-pressed={visibility === v}
                    onClick={() => setVisibility(v)}
                  >
                    {v === 'personal' ? '仅自己' : v === 'project' ? '工作区' : '团队'}
                  </button>
                ))}
              </Segmented>
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="text-my-xs text-my-secondary">标签</span>
            <input
              className="my-input"
              value={tagsRaw}
              placeholder="逗号分隔（可选）"
              onChange={(e) => setTagsRaw(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <span className="text-my-xs text-my-secondary">正文（Markdown）</span>
            <textarea
              className="my-input font-mono text-my-xs"
              rows={10}
              value={content}
              placeholder="输入正文…"
              onChange={(e) => setContent(e.target.value)}
            />
          </div>

          {error && <p role="alert" className="text-my-xs text-my-danger-text">{error}</p>}
        </div>
        <footer className="flex shrink-0 justify-end gap-2 border-t border-my-line px-5 py-3">
          <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={busy || !title.trim() || !content.trim()}
            onClick={() => void submit()}
          >
            {busy ? '保存中…' : '保存'}
          </Button>
        </footer>
      </div>
    </Modal>
  )
}

/* ---------------- 导入本地文件（Base64 上传） ---------------- */

export function UploadFilesModal({
  open,
  initialFiles,
  collections,
  defaultCollectionId,
  ctx,
  onClose,
  onDone
}: {
  open: boolean
  initialFiles: File[]
  collections: KbCollection[]
  defaultCollectionId: string
  ctx: KbRequestContext
  onClose: () => void
  onDone: (summary: { ingested: KbDocument[]; skipped: number; errors: number }) => void
}): JSX.Element {
  const writableCollections = collections.filter((c) => !c.readonly)
  const [files, setFiles] = useState<File[]>([])
  const [collectionId, setCollectionId] = useState('')
  const [visibility, setVisibility] = useState<KbVisibility>('project')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    setFiles(initialFiles)
    const validDefault =
      defaultCollectionId && writableCollections.some((c) => c.id === defaultCollectionId)
        ? defaultCollectionId
        : writableCollections[0]?.id ?? ''
    setCollectionId(validDefault)
    setVisibility('project')
    setError('')
  }, [open, initialFiles, defaultCollectionId, collections])

  const selectedCol = writableCollections.find((c) => c.id === collectionId)

  const addFiles = (incoming: FileList | File[]): void => {
    const list = Array.from(incoming)
    setFiles((prev) => {
      const seen = new Set(prev.map((f) => `${f.name}:${f.size}`))
      const next = [...prev]
      for (const file of list) {
        const key = `${file.name}:${file.size}`
        if (!seen.has(key)) {
          seen.add(key)
          next.push(file)
        }
      }
      return next
    })
  }

  const submit = async (): Promise<void> => {
    if (!files.length || busy) return
    setBusy(true)
    setError('')
    try {
      let targetCollectionId = collectionId
      if (!targetCollectionId) {
        const created = await kbCreateCollection(ctx, {
          name: '默认知识库',
          scope: 'team',
          visibility: 'project'
        })
        targetCollectionId = created.collection.id
      }
      const encoded = await Promise.all(files.map(fileToKbUploadItem))
      const res = await kbUploadDocuments(ctx, {
        collectionId: targetCollectionId,
        files: encoded,
        visibility
      })
      onDone({
        ingested: res.ingested,
        skipped: res.skipped.length,
        errors: res.errors.length
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : '导入失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} placement="center" width={520} ariaLabel="导入文件">
      <div className="flex max-h-[var(--my-modal-max-height)] flex-col">
        <header className="flex shrink-0 items-center justify-between border-b border-my-line px-5 py-3.5">
          <h2 className="text-my-md font-semibold">导入文件</h2>
          <button type="button" className="my-icon-control" aria-label="关闭" onClick={onClose}>
            <X size={15} aria-hidden="true" />
          </button>
        </header>
        <div className="my-scrollbar min-h-0 space-y-4 overflow-y-auto px-5 py-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <span className="text-my-xs text-my-secondary">目标合集</span>
              <Dropdown
                disabled={!writableCollections.length}
                trigger={({ open: menuOpen, toggle }) => (
                  <button
                    type="button"
                    disabled={!writableCollections.length}
                    className="my-select-trigger my-select-trigger-sm"
                    aria-expanded={menuOpen}
                    onClick={toggle}
                  >
                    <span className="my-select-value truncate">
                      {selectedCol?.name ?? '默认知识库'}
                    </span>
                    <ChevronDown size={13} className="my-select-chevron shrink-0" aria-hidden="true" />
                  </button>
                )}
              >
                {(close) => (
                  <>
                    {writableCollections.map((col) => (
                      <DropdownItem
                        key={col.id}
                        selected={col.id === collectionId}
                        onClick={() => {
                          setCollectionId(col.id)
                          close()
                        }}
                      >
                        {col.name}
                      </DropdownItem>
                    ))}
                  </>
                )}
              </Dropdown>
            </div>

            <div className="flex flex-col items-start gap-1.5">
              <span className="block text-my-xs text-my-secondary">可见范围</span>
              <Segmented value={visibility} size="sm" ariaLabel="可见范围">
                {(['personal', 'project', 'team'] as const).map((v) => (
                  <button
                    key={v}
                    type="button"
                    className="my-segment my-segment-label"
                    aria-pressed={visibility === v}
                    onClick={() => setVisibility(v)}
                  >
                    {v === 'personal' ? '仅自己' : v === 'project' ? '工作区' : '团队'}
                  </button>
                ))}
              </Segmented>
            </div>
          </div>

          <div
            role="button"
            tabIndex={0}
            className="flex flex-col items-center justify-center gap-2 rounded-my-base border border-dashed border-my-line-strong bg-my-layer-1 px-4 py-6 text-center transition-colors hover:border-my-line-accent"
            onClick={() => inputRef.current?.click()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                inputRef.current?.click()
              }
            }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault()
              if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files)
            }}
          >
            <FileUp size={18} className="text-my-icon-secondary" aria-hidden="true" />
            <span className="my-item-title">选择或拖拽文件</span>
            <span className="text-my-2xs text-my-tertiary">MD · PDF · DOCX · XLSX · CSV · JSON · CODE</span>
            <input
              ref={inputRef}
              type="file"
              multiple
              accept={KB_V2_SUPPORTED_EXTENSIONS.join(',')}
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) addFiles(e.target.files)
                e.target.value = ''
              }}
            />
          </div>

          {files.length > 0 && (
            <div className="space-y-1.5">
              {files.map((file, idx) => (
                <div
                  key={`${file.name}-${file.size}-${idx}`}
                  className="flex items-center justify-between gap-2 rounded-my-base border border-my-line bg-my-panel px-3 py-1.5 text-my-xs"
                >
                  <span className="min-w-0 flex-1 truncate">{file.name}</span>
                  <span className="shrink-0 text-my-2xs text-my-tertiary tabular-nums">
                    {formatBytes(file.size)}
                  </span>
                  <button
                    type="button"
                    className="my-icon-control"
                    aria-label={`移除 ${file.name}`}
                    disabled={busy}
                    onClick={() => setFiles((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {error && <p role="alert" className="text-my-xs text-my-danger-text">{error}</p>}
        </div>
        <footer className="flex shrink-0 justify-end gap-2 border-t border-my-line px-5 py-3">
          <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={busy || !files.length}
            onClick={() => void submit()}
          >
            <Upload size={13} aria-hidden="true" />
            <span>{busy ? '导入中…' : `导入 (${files.length})`}</span>
          </Button>
        </footer>
      </div>
    </Modal>
  )
}

/* ---------------- 发布固定版本（无原生 select / dialog，保留 SHA-256 核对与幂等重试） ---------------- */

export function PublishMaterialModal({
  open,
  project,
  initial,
  onClose,
  onDone
}: {
  open: boolean
  project: TeamProject
  initial: TeamPublishedDocument | null
  onClose: () => void
  onDone: (result: TeamMaterialVersion) => void
}): JSX.Element {
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [kind, setKind] = useState<DocumentMaterialKind>('product-requirement')
  const [visibility, setVisibility] = useState<KbVisibility>('personal')
  const [stage, setStage] = useState<'edit' | 'review'>('edit')
  const [previewDigest, setPreviewDigest] = useState('')
  const materialIdRef = useRef<string>(crypto.randomUUID())
  const sourceIdRef = useRef<string>(crypto.randomUUID())
  const write = useWrite('/api/materials', teamMaterialVersionSchema, project.projectId, onDone)

  useEffect(() => {
    if (!open) return
    setTitle(initial?.material.title ?? '')
    setBody(initial?.text ?? '')
    setKind(initial?.material.kind ?? 'product-requirement')
    setVisibility(initial?.material.visibility ?? 'personal')
    setStage('edit')
    setPreviewDigest('')
    materialIdRef.current = initial?.material.materialId ?? crypto.randomUUID()
    sourceIdRef.current = crypto.randomUUID()
  }, [open, initial])

  const bytes = new TextEncoder().encode(body).byteLength
  const locked = write.busy || write.uncertain

  const handleSubmit = async (): Promise<void> => {
    if (stage === 'edit') {
      const value = await digest(body)
      setPreviewDigest(value)
      setStage('review')
      return
    }
    await write.submit({
      materialId: materialIdRef.current,
      projectId: project.projectId,
      title,
      kind,
      visibility,
      text: body,
      expectedVersion: initial?.material.version ?? null,
      expectedDigest: previewDigest,
      source: { kind: 'authored', sourceId: sourceIdRef.current, version: previewDigest }
    })
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      placement="center"
      width={680}
      ariaLabel={initial ? '发布下一版' : '发布固定版本'}
    >
      <div className="flex max-h-[var(--my-modal-max-height)] flex-col">
        <header className="flex shrink-0 items-center justify-between border-b border-my-line px-5 py-3.5">
          <div className="flex items-center gap-2">
            <h2 className="text-my-md font-semibold">{initial ? '发布下一版' : '发布固定版本'}</h2>
            {initial && <span className="tw-kb-badge">基于 v{initial.material.version}</span>}
          </div>
          <button type="button" className="my-icon-control" aria-label="关闭" onClick={onClose}>
            <X size={15} aria-hidden="true" />
          </button>
        </header>

        <div className="my-scrollbar min-h-0 space-y-3.5 overflow-y-auto px-5 py-4">
          <div className="flex flex-col gap-1.5">
            <span className="text-my-xs text-my-secondary">标题</span>
            <input
              className="my-input"
              maxLength={300}
              disabled={locked || stage === 'review'}
              value={title}
              placeholder="文档标题"
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <span className="text-my-xs text-my-secondary">资料类型</span>
              <Dropdown
                disabled={locked || stage === 'review'}
                trigger={({ open: menuOpen, toggle }) => (
                  <button
                    type="button"
                    disabled={locked || stage === 'review'}
                    className="my-select-trigger my-select-trigger-sm"
                    aria-expanded={menuOpen}
                    onClick={toggle}
                  >
                    <span className="my-select-value truncate">{kindName(kind)}</span>
                    <ChevronDown size={13} className="my-select-chevron shrink-0" aria-hidden="true" />
                  </button>
                )}
              >
                {(close) => (
                  <>
                    {documentMaterialKinds.map((value) => (
                      <DropdownItem
                        key={value}
                        selected={kind === value}
                        onClick={() => {
                          setKind(value)
                          close()
                        }}
                      >
                        {kindName(value)}
                      </DropdownItem>
                    ))}
                  </>
                )}
              </Dropdown>
            </div>

            <div className="flex flex-col items-start gap-1.5">
              <span className="block text-my-xs text-my-secondary">可见范围</span>
              <Segmented value={visibility} size="sm" ariaLabel="可见范围">
                {(['personal', 'project', 'team'] as const).map((v) => (
                  <button
                    key={v}
                    type="button"
                    disabled={locked || stage === 'review'}
                    className="my-segment my-segment-label"
                    aria-pressed={visibility === v}
                    onClick={() => setVisibility(v)}
                  >
                    {v === 'personal' ? '仅自己' : v === 'project' ? '工作区' : '团队'}
                  </button>
                ))}
              </Segmented>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-my-xs">
              <span className="text-my-secondary">正文（Markdown）</span>
              <span className="text-my-2xs text-my-tertiary tabular-nums">
                {formatBytes(bytes)} / {formatBytes(TEAM_MAX_DOCUMENT_BYTES)}
              </span>
            </div>
            <textarea
              className="my-input font-mono text-my-xs"
              rows={11}
              disabled={locked || stage === 'review'}
              value={body}
              placeholder="输入正文…"
              onChange={(e) => setBody(e.target.value)}
            />
          </div>

          {stage === 'review' && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-my-base border border-my-line bg-my-layer-1 px-3 py-2 text-my-xs">
              <span className="text-my-secondary">
                {visibilityName(visibility)} · {initial ? `v${initial.material.version + 1}` : 'v1'}
              </span>
              <code className="text-my-2xs text-my-tertiary">SHA-256 {truncateMiddle(previewDigest)}</code>
            </div>
          )}

          {write.error && <p role="alert" className="text-my-xs text-my-danger-text">{write.error}</p>}
          {write.uncertain && (
            <p role="status" className="text-my-xs text-my-warning-text">
              结果待核对，重试将沿用原操作标识
            </p>
          )}
        </div>

        <footer className="flex shrink-0 justify-end gap-2 border-t border-my-line px-5 py-3">
          {stage === 'review' ? (
            <Button variant="ghost" size="sm" disabled={locked} onClick={() => setStage('edit')}>
              返回修改
            </Button>
          ) : (
            <Button variant="ghost" size="sm" disabled={locked} onClick={onClose}>
              取消
            </Button>
          )}
          <Button
            variant="primary"
            size="sm"
            disabled={write.busy || !title.trim() || !body.trim() || bytes > TEAM_MAX_DOCUMENT_BYTES}
            onClick={() => void handleSubmit()}
          >
            {write.busy
              ? '发布中…'
              : write.uncertain
                ? '重试发布'
                : stage === 'edit'
                  ? '核对发布'
                  : '确认发布'}
          </Button>
        </footer>
      </div>
    </Modal>
  )
}

/* ---------------- 关联任务 ---------------- */

export function AdoptTaskModal({
  open,
  doc,
  chunkSeq,
  ctx,
  onClose,
  onDone
}: {
  open: boolean
  doc: KbDocument | null
  chunkSeq?: number
  ctx: KbRequestContext
  onClose: () => void
  onDone: (taskId: string) => void
}): JSX.Element {
  const [tasks, setTasks] = useState<KbProjectTaskSummary[]>([])
  const [loadingTasks, setLoadingTasks] = useState(false)
  const [taskId, setTaskId] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setTaskId('')
    setNote('')
    setError('')
    setLoadingTasks(true)
    const controller = new AbortController()
    void kbListProjectTasks({ ...ctx, signal: controller.signal })
      .then((list) => {
        setTasks(list)
        if (list[0]) setTaskId(list[0].id)
      })
      .finally(() => setLoadingTasks(false))
    return () => controller.abort()
  }, [open, ctx.projectId, ctx.session.csrfToken])

  const selectedTask = tasks.find((t) => t.id === taskId)

  const submit = async (): Promise<void> => {
    if (!doc || !taskId.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      await kbAdoptDocumentToTask(ctx, doc.id, {
        taskId: taskId.trim(),
        chunkSeq,
        note: note.trim() || undefined,
        spaceId: selectedTask?.spaceId
      })
      onDone(taskId.trim())
    } catch (err) {
      setError(err instanceof Error ? err.message : '关联失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} placement="center" width={460} ariaLabel="关联任务">
      <div className="flex flex-col">
        <header className="flex items-center justify-between border-b border-my-line px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="text-my-md font-semibold">关联任务</h2>
            {chunkSeq !== undefined && <span className="tw-kb-badge">分段 #{chunkSeq + 1}</span>}
          </div>
          <button type="button" className="my-icon-control" aria-label="关闭" onClick={onClose}>
            <X size={15} aria-hidden="true" />
          </button>
        </header>
        <div className="space-y-3.5 px-5 py-4">
          {doc && (
            <div className="truncate rounded-my-base border border-my-line bg-my-layer-1 px-3 py-2 text-my-xs text-my-secondary">
              {doc.title}
            </div>
          )}

          <div className="space-y-1.5">
            <span className="text-my-xs text-my-secondary">目标任务</span>
            {tasks.length > 0 ? (
              <Dropdown
                trigger={({ open: menuOpen, toggle }) => (
                  <button
                    type="button"
                    className="my-select-trigger my-select-trigger-sm"
                    aria-expanded={menuOpen}
                    onClick={toggle}
                  >
                    <span className="my-select-value truncate">
                      {selectedTask?.title ?? '选择任务'}
                    </span>
                    <ChevronDown size={13} className="my-select-chevron shrink-0" aria-hidden="true" />
                  </button>
                )}
              >
                {(close) => (
                  <>
                    {tasks.map((t) => (
                      <DropdownItem
                        key={t.id}
                        selected={t.id === taskId}
                        trailing={
                          t.spaceName ? (
                            <span className="text-my-2xs text-my-tertiary">{t.spaceName}</span>
                          ) : undefined
                        }
                        onClick={() => {
                          setTaskId(t.id)
                          close()
                        }}
                      >
                        {t.title}
                      </DropdownItem>
                    ))}
                  </>
                )}
              </Dropdown>
            ) : (
              <input
                className="my-input"
                value={taskId}
                placeholder={loadingTasks ? '读取任务中…' : '输入任务 ID'}
                onChange={(e) => setTaskId(e.target.value)}
              />
            )}
          </div>

          <div className="space-y-1.5">
            <span className="text-my-xs text-my-secondary">备注（可选）</span>
            <input
              className="my-input"
              value={note}
              placeholder="关联说明"
              onChange={(e) => setNote(e.target.value)}
            />
          </div>

          {error && <p role="alert" className="text-my-xs text-my-danger-text">{error}</p>}
        </div>
        <footer className="flex justify-end gap-2 border-t border-my-line px-5 py-3">
          <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" size="sm" disabled={busy || !taskId.trim()} onClick={() => void submit()}>
            {busy ? '关联中…' : '确认关联'}
          </Button>
        </footer>
      </div>
    </Modal>
  )
}
