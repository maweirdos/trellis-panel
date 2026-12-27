import { create } from 'zustand'
import { stageKnowledgeReferenceHandoff } from '@/acp/knowledge-reference-handoff'
import { api } from '@/api'
import { stashComposerPrompt } from '@/conversation-workbench/promptStashStore'
import { useKnowledgeDiscussion } from '@/knowledge/discussion-panel'
import { useKnowledgeRequest } from '@/knowledge/request-intake'
import { projectRootKey } from '@/my/navigation'
import { useApp } from '@/store'
import type {
  KbDocumentFormat,
  KbDocumentStatus,
  KbRetrievalMode,
  KbScope,
  KbSourceKind
} from '@shared/kb-v2'

export type KbSection = 'kb' | 'hit-test' | 'team-docs' | 'personal'
export type KbViewMode = 'grid' | 'list' | 'split'
export type KbFormatTab = 'all' | 'doc' | 'code' | 'spec' | 'material'

export interface KbFilterState {
  formats: KbDocumentFormat[]
  status?: KbDocumentStatus
  sourceKind?: KbSourceKind
  tag?: string
}

const RECENT_QUERIES_KEY = 'crux.kb2.recent-queries.v1'
const VIEW_PREFS_KEY = 'crux.kb2.view-prefs.v1'

function loadRecentQueries(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_QUERIES_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).slice(0, 8) : []
  } catch {
    return []
  }
}

function saveRecentQueries(queries: string[]): void {
  try {
    localStorage.setItem(RECENT_QUERIES_KEY, JSON.stringify(queries.slice(0, 8)))
  } catch {
    // ignore storage errors
  }
}

function loadViewMode(): KbViewMode {
  try {
    const raw = localStorage.getItem(VIEW_PREFS_KEY)
    if (raw === 'grid' || raw === 'list' || raw === 'split') return raw
  } catch {
    // ignore
  }
  return 'grid'
}

export interface KbV2UiState {
  section: KbSection
  scopeFilter: KbScope | 'all'
  selectedCollectionId: string | null
  viewMode: KbViewMode
  formatTab: KbFormatTab
  searchQuery: string
  retrievalMode: KbRetrievalMode
  filters: KbFilterState
  selectedDocId: string | null
  activeChunkSeq: number | null
  checkedDocIds: string[]
  lastCheckedDocId: string | null
  recentQueries: string[]
  pendingShares: ReadonlyMap<string, symbol>
  pendingSpecPath: string | null

  setSection: (section: KbSection) => void
  setScopeFilter: (scope: KbScope | 'all') => void
  selectCollection: (collectionId: string | null) => void
  setViewMode: (mode: KbViewMode) => void
  setFormatTab: (tab: KbFormatTab) => void
  setSearchQuery: (query: string) => void
  setRetrievalMode: (mode: KbRetrievalMode) => void
  setFilters: (patch: Partial<KbFilterState>) => void
  toggleFormatFilter: (format: KbDocumentFormat) => void
  clearFilters: () => void
  openDoc: (docId: string | null, chunkSeq?: number | null) => void
  setActiveChunkSeq: (chunkSeq: number | null) => void
  toggleCheckDoc: (docId: string, orderedIds?: string[], shiftKey?: boolean) => void
  setCheckedDocIds: (ids: string[]) => void
  clearCheckedDocs: () => void
  pushRecentQuery: (query: string) => void
  removeRecentQuery: (query: string) => void
  beginShare: (owner: symbol, keys: readonly string[]) => boolean
  endShare: (owner: symbol) => void
  setPendingSpecPath: (path: string | null) => void
}

const EMPTY_FILTERS: KbFilterState = { formats: [] }

export const useKbV2Ui = create<KbV2UiState>((set, get) => ({
  section: 'kb',
  scopeFilter: 'all',
  selectedCollectionId: null,
  viewMode: loadViewMode(),
  formatTab: 'all',
  searchQuery: '',
  retrievalMode: 'hybrid',
  filters: EMPTY_FILTERS,
  selectedDocId: null,
  activeChunkSeq: null,
  checkedDocIds: [],
  lastCheckedDocId: null,
  recentQueries: loadRecentQueries(),
  pendingShares: new Map(),
  pendingSpecPath: null,

  setSection: (section) => set({ section }),
  setScopeFilter: (scopeFilter) => set({ scopeFilter, selectedCollectionId: null, checkedDocIds: [] }),
  selectCollection: (selectedCollectionId) => set({ section: 'kb', selectedCollectionId, checkedDocIds: [] }),
  setViewMode: (viewMode) => {
    try {
      localStorage.setItem(VIEW_PREFS_KEY, viewMode)
    } catch {
      // ignore
    }
    set({ viewMode })
  },
  setFormatTab: (formatTab) => set({ formatTab, checkedDocIds: [] }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  setRetrievalMode: (retrievalMode) => set({ retrievalMode }),
  setFilters: (patch) => set((state) => ({ filters: { ...state.filters, ...patch } })),
  toggleFormatFilter: (format) => set((state) => {
    const exists = state.filters.formats.includes(format)
    const formats = exists
      ? state.filters.formats.filter((item) => item !== format)
      : [...state.filters.formats, format]
    return { filters: { ...state.filters, formats } }
  }),
  clearFilters: () => set({ filters: EMPTY_FILTERS }),
  openDoc: (selectedDocId, chunkSeq = null) => set({ selectedDocId, activeChunkSeq: chunkSeq }),
  setActiveChunkSeq: (activeChunkSeq) => set({ activeChunkSeq }),
  toggleCheckDoc: (docId, orderedIds, shiftKey) => set((state) => {
    if (shiftKey && orderedIds && state.lastCheckedDocId) {
      const a = orderedIds.indexOf(state.lastCheckedDocId)
      const b = orderedIds.indexOf(docId)
      if (a >= 0 && b >= 0) {
        const [start, end] = a < b ? [a, b] : [b, a]
        const range = orderedIds.slice(start, end + 1)
        const merged = Array.from(new Set([...state.checkedDocIds, ...range]))
        return { checkedDocIds: merged, lastCheckedDocId: docId }
      }
    }
    const exists = state.checkedDocIds.includes(docId)
    const next = exists
      ? state.checkedDocIds.filter((id) => id !== docId)
      : [...state.checkedDocIds, docId]
    return { checkedDocIds: next, lastCheckedDocId: docId }
  }),
  setCheckedDocIds: (checkedDocIds) => set({ checkedDocIds }),
  clearCheckedDocs: () => set({ checkedDocIds: [], lastCheckedDocId: null }),
  pushRecentQuery: (query) => {
    const trimmed = query.trim()
    if (!trimmed) return
    const next = [trimmed, ...get().recentQueries.filter((item) => item !== trimmed)].slice(0, 8)
    saveRecentQueries(next)
    set({ recentQueries: next })
  },
  removeRecentQuery: (query) => {
    const next = get().recentQueries.filter((item) => item !== query)
    saveRecentQueries(next)
    set({ recentQueries: next })
  },
  // 共享请求跨弹窗存活。整批先占用目标，避免重叠批次只提交一部分。
  beginShare: (owner, keys) => {
    const pending = get().pendingShares
    if (keys.some((key) => pending.has(key))) return false
    const next = new Map(pending)
    for (const key of keys) next.set(key, owner)
    set({ pendingShares: next })
    return true
  },
  endShare: (owner) => {
    const next = new Map(get().pendingShares)
    for (const [key, value] of next) {
      if (value === owner) next.delete(key)
    }
    set({ pendingShares: next })
  },
  setPendingSpecPath: (pendingSpecPath) => set({ pendingSpecPath })
}))

/** 统计当前激活的筛选器数量 */
export function countActiveFilters(filters: KbFilterState): number {
  return filters.formats.length + (filters.status ? 1 : 0) + (filters.sourceKind ? 1 : 0) + (filters.tag ? 1 : 0)
}

/** 根据顶部 Format Tab 展开成格式列表 */
export function formatsForTab(tab: KbFormatTab): KbDocumentFormat[] | undefined {
  switch (tab) {
    case 'doc': return ['md', 'txt', 'pdf', 'docx', 'xlsx', 'csv', 'html', 'creation']
    case 'code': return ['code', 'json']
    case 'spec': return ['spec']
    case 'material': return ['material']
    case 'all': return undefined
  }
}

export interface AgentCitationInput {
  title: string
  excerpt?: string
  relativePath?: string
  displayedRevision?: string
  selectionToken?: string
  projectGeneration?: number
  headingPath?: string[]
  startLine?: number
  endLine?: number
}

/** 统一“引用到 Agent”交接：优先走项目内会话引用或讨论面板，个人/无项目时同步写入对话暂存并复制。 */
export function handOffKbToAgent(input: AgentCitationInput): void {
  const app = useApp.getState()
  const root = app.snapshot?.meta.root
  const heading = input.headingPath?.length ? ` § ${input.headingPath.join(' / ')}` : ''
  const lineRange = input.startLine && input.endLine ? ` (L${input.startLine}–L${input.endLine})` : ''
  const headerLine = `[资料引用] ${input.title}${heading}${lineRange}${input.relativePath ? ` · ${input.relativePath}` : ''}`
  const body = input.excerpt?.trim() ? `${headerLine}\n\n> ${input.excerpt.trim().slice(0, 1800).replace(/\n/g, '\n> ')}` : headerLine

  // 1. 若有已核验的项目文件快照，优先走结构化 KnowledgeReference 交接
  if (root && input.relativePath && input.displayedRevision && input.selectionToken && input.projectGeneration !== undefined) {
    const staged = stageKnowledgeReferenceHandoff({
      root,
      selectionToken: input.selectionToken,
      projectGeneration: input.projectGeneration,
      document: {
        title: input.title,
        relativePath: input.relativePath,
        displayedRevision: input.displayedRevision
      }
    })
    if (staged && useKnowledgeDiscussion.getState().show(root)) {
      app.pushToast({ kind: 'success', title: '已引用到 Agent', body: input.title })
      return
    }
  }

  // 2. 若已打开本机项目，通过讨论面板 / 工程对话接力
  if (root && projectRootKey(root)) {
    const staged = useKnowledgeRequest.getState().stage({
      root,
      title: input.title,
      description: body,
      intent: 'discussion',
      source: { kind: 'manual' }
    })
    if (staged) {
      app.pushToast({ kind: 'success', title: '已发送到工程对话', body: input.title })
      return
    }
  }

  // 3. 个人 / 团队无本地目录模式：写入对话草稿暂存盒并复制剪贴板，直达对话页
  stashComposerPrompt({
    prompt: body,
    references: [{ id: crypto.randomUUID(), label: input.title, text: input.excerpt?.slice(0, 1200) || input.title }]
  })
  if (typeof api?.copyToClipboard === 'function') {
    void api.copyToClipboard(body).catch(() => undefined)
  }
  app.setPage('chat')
  app.pushToast({ kind: 'success', title: '已引用到对话暂存', body: input.title })
}
