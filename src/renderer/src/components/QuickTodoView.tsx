import { clsx } from 'clsx'
import { ClipboardList, X, Trash2, Check, ChevronRight, Save, Split } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { api } from '@/api'
import { summarizeFeedbackMessage } from '@/my/FeedbackNotice'
import { BrandLoader, Button, DisclosureGrid, Segmented, useFlipList, useRetainedValue } from '@/my/ui'
import { useApp } from '@/store'
import { registerColdParkHandler } from '@/utils/memory-hygiene'
import { errorMessage } from '@shared/errors'
import { FloatingFrame, FloatingIconButton, readFloatingPreference, writeFloatingPreference } from './FloatingWindow'

const DRAFT_KEY = 'crux:quickTodoDraft'
const LIST_OPEN_KEY = 'crux:quickTodoListOpen'
const QUICK_TODO_IDLE_DESTROY_MS = 5 * 60 * 1000
const REQUIRED_TEXT = '请输入待办内容'

type ListState = { root: string; status: 'loading' | 'refreshing' | 'ready' } | { root: string; status: 'error'; message: string }

/** 标题取首个非空行，剥掉 markdown 前缀（#/列表符/序号），截断 60 字 */
function deriveTitle(text: string): string {
  const first = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0) ?? ''
  const clean = first
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+[.、)．]\s*/, '')
  return clean.slice(0, 60) || '速记待办'
}

/** 拆分候选：每个非空行各算一点（剥掉列表符/序号），>=2 行才可拆分 */
function splitLines(text: string): string[] {
  return text
    .split('\n')
    .map((l) =>
      l
        .trim()
        .replace(/^[-*+]\s+\[[ xX]\]\s*/, '')
        .replace(/^[-*+]\s+/, '')
        .replace(/^\d+[.、)．]\s*/, '')
        .trim()
    )
    .filter((l) => l.length > 0)
}

/**
 * 速记窗视图（全局热键呼出的 Markdown 编辑窗，540x420）：
 * 多行 Markdown 记录测试问题/待办 → Ctrl+Enter 或「保存」整段一条落盘，
 * 或「拆分保存」每个非空行各存一条；Esc/失焦隐藏，草稿本地保留，不触碰主面板当前页面。
 */
export function QuickTodoView(): JSX.Element {
  const snapshot = useApp((s) => s.snapshot)
  const todos = useApp((s) => s.todos)

  const [text, setText] = useState(() => readFloatingPreference(DRAFT_KEY) ?? '')
  const [priority, setPriority] = useState('P2')
  const [saving, setSaving] = useState<'single' | 'split' | null>(null)
  const busy = saving !== null
  const [flash, setFlash] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [listOpen, setListOpen] = useState(() => readFloatingPreference(LIST_OPEN_KEY) !== 'false')
  const [listState, setListState] = useState<ListState | null>(null)
  const saveLock = useRef(false)
  const composing = useRef(false)
  const mounted = useRef(false)
  const owner = useRef(0)
  const activation = useRef(0)
  const visible = useRef(document.visibilityState !== 'hidden')
  const draftRevision = useRef(0)
  const readRequest = useRef(0)
  const deleteLocks = useRef(new Set<string>())
  const [deleting, setDeleting] = useState<string[]>([])
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const idleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const rowsRef = useRef<HTMLDivElement>(null)
  const projectRoot = snapshot?.meta.root

  const clearFlash = useCallback((): void => {
    if (flashTimer.current !== null) clearTimeout(flashTimer.current)
    flashTimer.current = null
    setFlash(null)
  }, [])
  const hide = useCallback((): void => {
    visible.current = false
    activation.current += 1
    clearFlash()
    setError(null)
  }, [clearFlash])
  const close = useCallback((): void => {
    hide()
    const currentActivation = activation.current
    void api.closeQuickTodo().catch((cause: unknown) => {
      if (!mounted.current || activation.current !== currentActivation) return
      visible.current = !document.hidden
      setError(errorMessage(cause) ?? '隐藏速记待办失败，请重试')
    })
  }, [hide])

  const refreshTodos = useCallback(async (): Promise<void> => {
    const root = useApp.getState().snapshot?.meta.root
    if (!root) return
    const currentOwner = owner.current
    const request = ++readRequest.current
    const current = (): boolean => mounted.current && owner.current === currentOwner && readRequest.current === request && useApp.getState().snapshot?.meta.root === root
    setListState((previous) => ({ root, status: previous?.root === root && previous.status !== 'loading' ? 'refreshing' : 'loading' }))
    try {
      const result = await api.todoList()
      if (!current()) return
      if (!result.ok || !result.todos) throw new Error(result.error || '待办列表读取失败')
      useApp.setState({ todos: result.todos })
      setListState({ root, status: 'ready' })
    } catch (cause) {
      if (current()) setListState({ root, status: 'error', message: errorMessage(cause) ?? '待办列表读取失败' })
    }
  }, [])

  useLayoutEffect(() => {
    mounted.current = true
    const off = useApp.subscribe((next, previous) => {
      if (next.snapshot?.meta.root !== previous.snapshot?.meta.root) {
        owner.current += 1
        activation.current += 1
        composing.current = false
        setListState(null)
        clearFlash()
        setError(null)
      }
    })
    return () => { mounted.current = false; owner.current += 1; off() }
  }, [clearFlash])

  useEffect(() => {
    if (projectRoot && visible.current) textareaRef.current?.focus()
    void refreshTodos()
  }, [projectRoot, refreshTodos])

  useEffect(() => {
    const release = (): void => {
      if (!document.hidden || visible.current || saveLock.current || deleteLocks.current.size || composing.current || priority !== 'P2') return
      const draft = textareaRef.current?.value
      if (draft !== undefined && draft === (readFloatingPreference(DRAFT_KEY) ?? '')) api.windowClose()
    }
    const offIdle = registerColdParkHandler('quick-todo', release)
    const visibility = (): void => {
      clearTimeout(idleTimer.current)
      if (!document.hidden) return
      hide()
      idleTimer.current = setTimeout(release, QUICK_TODO_IDLE_DESTROY_MS)
    }
    document.addEventListener('visibilitychange', visibility)
    if (document.hidden) visibility()
    return () => {
      document.removeEventListener('visibilitychange', visibility)
      clearTimeout(idleTimer.current)
      offIdle()
    }
  }, [busy, deleting, hide, priority])

  useEffect(() => {
    if (visible.current) textareaRef.current?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !composing.current && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault()
        close()
      }
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', hide)
    // 窗口常驻复用（隐藏而非销毁），每次热键呼出后把焦点放回编辑区
    const offShown = api.onQuickTodoShown(() => {
      clearTimeout(idleTimer.current)
      if (!visible.current) composing.current = false
      visible.current = true
      activation.current += 1
      clearFlash()
      setError(null)
      textareaRef.current?.focus()
      void refreshTodos()
    })
    const offSnapshot = api.onSnapshotUpdated((next) => useApp.getState().setSnapshot(next))
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', hide)
      offShown()
      offSnapshot()
      if (flashTimer.current) clearTimeout(flashTimer.current)
    }
  }, [clearFlash, close, hide, refreshTodos])

  const showToast = (msg: string): void => {
    setFlash(msg)
    if (flashTimer.current) clearTimeout(flashTimer.current)
    flashTimer.current = setTimeout(() => { setFlash(null); flashTimer.current = null }, 2500)
  }

  const updateText = (next: string, edited = true): void => {
    if (edited) draftRevision.current += 1
    setText(next)
    writeFloatingPreference(DRAFT_KEY, next)
  }

  const points = splitLines(text)
  const canSave = text.trim().length > 0 && !!snapshot

  const saveContext = (): { owns: () => boolean; feedback: () => boolean; restoreFocus: () => void; revision: number } => {
    const currentOwner = owner.current
    const currentActivation = activation.current
    const revision = draftRevision.current
    const focusOwner = document.activeElement
    const owns = (): boolean => mounted.current && owner.current === currentOwner && useApp.getState().snapshot?.meta.root === projectRoot
    const active = (): boolean => owns() && visible.current && activation.current === currentActivation
    return { owns, revision, feedback: () => active() && draftRevision.current === revision, restoreFocus: () => {
      if (active() && (document.activeElement === focusOwner || document.activeElement === document.body)) textareaRef.current?.focus({ preventScroll: true })
    } }
  }

  const save = async (): Promise<void> => {
    if (!canSave || saveLock.current || composing.current || useApp.getState().snapshot?.meta.root !== projectRoot) return
    const context = saveContext()
    saveLock.current = true
    setSaving('single')
    setError(null)
    clearFlash()
    try {
      const res = await api.todoSave({ title: deriveTitle(text), description: text.trim(), priority, source: 'manual' })
      if (!context.owns()) return
      if (!res.ok) throw new Error(res.error || '保存失败，请重试')
      const feedback = context.feedback()
      if (draftRevision.current === context.revision) updateText('', false)
      if (feedback) showToast('已保存 1 条')
      void refreshTodos()
    } catch (cause) { if (context.feedback()) setError(errorMessage(cause) ?? '保存失败，请重试') }
    finally { saveLock.current = false; if (mounted.current) setSaving(null); context.restoreFocus() }
  }

  const saveSplit = async (): Promise<void> => {
    if (!canSave || points.length < 2 || saveLock.current || composing.current || useApp.getState().snapshot?.meta.root !== projectRoot) return
    const context = saveContext()
    saveLock.current = true
    setSaving('split')
    setError(null)
    clearFlash()
    let ok = 0
    const remaining: string[] = []
    try {
      for (const line of points) {
        if (!context.owns()) return
        try {
          const res = await api.todoSave({ title: line.slice(0, 60), description: line, priority, source: 'manual' })
          if (res.ok) ok += 1
          else remaining.push(line)
        } catch { remaining.push(line) }
      }
      if (!context.owns()) return
      // Failed lines remain editable so a partial save never discards the draft.
      const feedback = context.feedback()
      if (draftRevision.current === context.revision) updateText(remaining.join('\n'), false)
      if (feedback) {
        if (remaining.length) setError(`已保存 ${ok} 条，${remaining.length} 条未保存，请重试`)
        else showToast(`已保存 ${ok} 条`)
      }
      void refreshTodos()
    } catch (cause) { if (context.feedback()) setError(errorMessage(cause) ?? '拆分保存失败，请重试') }
    finally { saveLock.current = false; if (mounted.current) setSaving(null); context.restoreFocus() }
  }

  const remove = async (id: string): Promise<void> => {
    if (deleteLocks.current.has(id)) return
    const context = saveContext()
    deleteLocks.current.add(id)
    setDeleting([...deleteLocks.current])
    clearFlash()
    setError(null)
    try {
      const result = await api.todoDelete(id)
      if (!context.owns()) return
      if (!result.ok) throw new Error(result.error || '删除失败')
      context.restoreFocus()
      useApp.setState((state) => ({ todos: state.todos.filter((todo) => todo.id !== id) }))
      void refreshTodos()
    } catch (cause) { if (context.feedback()) setError(errorMessage(cause) ?? '删除失败，请重试') }
    finally {
      deleteLocks.current.delete(id)
      if (mounted.current) setDeleting([...deleteLocks.current])
    }
  }

  const toggleList = (): void => {
    const next = !listOpen
    setListOpen(next)
    writeFloatingPreference(LIST_OPEN_KEY, String(next))
  }

  const list = listState?.root === projectRoot ? listState : null
  const listError = list?.status === 'error' ? summarizeFeedbackMessage(list.message) : null
  const loading = !!snapshot && (!list || list.status === 'loading' || list.status === 'refreshing')
  const pending = list && list.status !== 'loading' ? todos.filter((t) => t.status === 'pending') : []
  const recent = pending.slice(0, 8)
  useFlipList(rowsRef, recent.map((todo) => todo.id).join('|'), { enabled: listOpen })
  const feedback = summarizeFeedbackMessage(error ?? undefined)
  const lastFlash = useRetainedValue(flash)

  return (
    <FloatingFrame>
      {/* 顶栏：可拖拽 + 折叠列表 + 关闭 */}
      <div className="drag-region my-floating-header">
        <ClipboardList size={16} className="shrink-0 text-my-icon-secondary" />
        <span className="shrink-0 text-my-sm font-medium">速记待办</span>
        <span className="min-w-0 flex-1 truncate text-my-xs text-my-secondary" title={snapshot?.meta.name}>{snapshot?.meta.name ?? '未打开项目'}</span>
        {snapshot && <FloatingIconButton className="my-icon-control" onClick={toggleList} aria-expanded={listOpen} aria-controls="quick-todo-recent" label={listOpen ? '收起最近待办' : '展开最近待办'}>
          <ChevronRight size={13} className="my-disclosure-chevron" data-open={listOpen} aria-hidden="true" />
        </FloatingIconButton>}
        <FloatingIconButton
          className="my-icon-control"
          onClick={close}
          label="隐藏速记待办 (Esc)"
        >
          <X size={12} />
        </FloatingIconButton>
      </div>

      {/* Markdown 编辑区 */}
      <textarea
        ref={textareaRef}
        value={text}
        disabled={!snapshot}
        readOnly={busy}
        aria-label="待办内容"
        aria-describedby={error ? 'quick-todo-feedback' : undefined}
        aria-invalid={error === REQUIRED_TEXT || undefined}
        onChange={(e) => { updateText(e.target.value); clearFlash(); setError(null) }}
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={() => { composing.current = false }}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return
            e.preventDefault()
            if (!busy && !text.trim()) {
              clearFlash()
              setError(REQUIRED_TEXT)
              return
            }
            void save()
          }
        }}
        placeholder={snapshot ? '待办内容' : undefined}
        className={clsx('my-floating-editor my-scrollbar no-drag min-h-0 flex-1 resize-none bg-transparent text-my-md leading-relaxed text-my-primary placeholder:text-my-placeholder select-text', error === REQUIRED_TEXT && 'my-shake')}
        spellCheck={false}
      />

      {/* 最近待办列表（可折叠） */}
      <DisclosureGrid key={projectRoot} open={!!snapshot && listOpen} mode="flow" className="shrink-0">
        <div id="quick-todo-recent" className="my-floating-recent my-scrollbar no-drag">
          <div className="mb-1 flex items-center justify-between gap-2 px-2 text-my-xs text-my-secondary">
            <span className="shrink-0">待处理</span>
            {loading && <span className="my-page-loading-indicator inline-flex items-center gap-1" role="status"><BrandLoader size={14} />读取中</span>}
            {list?.status === 'ready' && <span className="tabular-nums">{pending.length}</span>}
            {listError && <>
              <span className="ml-auto truncate text-my-danger-text" role="alert" title={listError.diagnostic ?? listError.summary}>待办列表读取失败</span>
              <button type="button" className="my-composer-control shrink-0 px-1 text-my-primary" onClick={() => {
                textareaRef.current?.focus({ preventScroll: true })
                void refreshTodos()
              }}>重试</button>
            </>}
          </div>
          {list?.status === 'ready' && !pending.length && <div className="my-item-description py-2 text-center">暂无待办</div>}
          {recent.length > 0 && (
            <div className="space-y-0.5" ref={rowsRef}>
              {recent.map((t) => (
                <div
                  key={t.id}
                  data-flip-id={t.id}
                  className="flex items-center gap-2 rounded-my-base px-2 py-1 hover:bg-my-layer-2-hover"
                  title={t.title}
                >
                  <span
                    className={clsx(
                      'h-1.5 w-1.5 shrink-0 rounded-full',
                      t.priority === 'P0'
                        ? 'bg-my-urgent'
                        : t.priority === 'P1'
                          ? 'bg-my-high'
                          : t.priority === 'P3'
                            ? 'bg-my-low'
                            : 'bg-my-medium'
                    )}
                  />
                  <span className="my-item-title min-w-0 flex-1 truncate">{t.title}</span>
                  <FloatingIconButton
                    className="my-icon-control"
                    aria-busy={deleting.includes(t.id) || undefined}
                    aria-disabled={deleting.includes(t.id) || undefined}
                    onClick={() => void remove(t.id)}
                    label={`删除待办：${t.title}`}
                  >
                    {deleting.includes(t.id) ? <BrandLoader size={14} className="my-page-loading-indicator" /> : <Trash2 size={12} />}
                  </FloatingIconButton>
                </div>
              ))}
            </div>
          )}
        </div>
      </DisclosureGrid>

      {/* 底栏：优先级 + 保存动作 */}
      <div id="quick-todo-feedback" className="my-floating-feedback flex h-8 items-center" role={error ? 'alert' : 'status'} aria-atomic="true">
        {error ? <span className="my-subview-stage truncate text-my-danger-text" title={feedback.diagnostic ?? feedback.summary}>{feedback.summary ?? '操作失败，请重试'}</span> : (
          <span aria-hidden={!flash || undefined} className={clsx('flex items-center gap-1 text-my-success-text motion-safe:transition-opacity', flash ? 'duration-fast ease-out' : 'opacity-0 duration-exit ease-exit')}>
            {lastFlash && <Check size={13} className="my-check-draw" aria-hidden="true" />}{lastFlash}
          </span>
        )}
      </div>
      <div className="my-floating-footer no-drag flex-wrap gap-y-2">
        <Segmented value={priority} size="sm" ariaLabel="待办优先级">
          {(
            [
              ['P0', 'text-my-urgent'],
              ['P1', 'text-my-high'],
              ['P2', 'text-my-medium'],
              ['P3', 'text-my-low']
            ] as const
          ).map(([p, tone]) => (
            <button
              key={p}
              onClick={() => setPriority(p)}
              disabled={!snapshot || busy}
              aria-pressed={priority === p}
              title={`优先级 ${p}`}
              className={clsx('no-drag my-segment font-mono disabled:opacity-40', tone)}
            >
              {p}
            </button>
          ))}

        </Segmented>
        <div className="ml-auto flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void saveSplit()}
            disabled={!canSave || points.length < 2}
            aria-disabled={busy || undefined}
            aria-busy={saving === 'split' || undefined}
            title="按行拆分保存"
          >
            {saving === 'split' ? <BrandLoader size={14} className="my-page-loading-indicator" /> : <Split size={14} />}
            {points.length >= 2 ? `拆分保存 ${points.length} 条` : '拆分保存'}
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => void save()}
            disabled={!canSave}
            aria-disabled={busy || undefined}
            aria-busy={saving === 'single' || undefined}
            aria-keyshortcuts="Control+Enter Meta+Enter"
            title="保存 (Ctrl+Enter)"
          >
            {saving === 'single' ? <BrandLoader size={14} className="my-page-loading-indicator" /> : <Save size={14} />}
            保存
          </Button>
        </div>
      </div>
    </FloatingFrame>
  )
}
