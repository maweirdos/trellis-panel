import type { AppSlice, SessionSlice } from '../types'
import type { Settings, ProjectSnapshot } from '../../../../shared/types'
import { snapshotCursor, type ProjectSnapshotCursor } from '@shared/project-snapshot'
import { WEKNORA_DEFAULTS } from '../../../../shared/types'
import { nextQuickToggleTheme, resolveThemePreference } from '../../../../shared/theme'
import { api } from '../../api'
import { loadInbox, reconcileInbox } from '../inbox-storage'
import { loadLastNavigationLocation, loadStartupNavigationLocation } from '../../my/navigation-preferences'
import { projectRootKey } from '../../my/navigation'

/**
 * 新增设置节在"渲染层新代码 + 主进程旧代码"混跑（dev 热更新只刷渲染层）或
 * 旧 settings.json 下会缺失，这里统一补默认值，页面侧不再假设节一定存在。
 */
const PROXY_DEFAULTS = { enabled: false, url: '' }

export function normalizeSettings(s: Settings): Settings {
  return {
    ...s,
    weknora: { ...WEKNORA_DEFAULTS, ...(s.weknora ?? {}) },
    proxy: { ...PROXY_DEFAULTS, ...(s.proxy ?? {}) }
  }
}

export const sessionSlice: AppSlice<SessionSlice> = (set, get) => {
  let closedGeneration = -1
  let latest: Pick<ProjectSnapshotCursor, 'projectRoot' | 'projectGeneration' | 'revision'> | null = null
  const acceptSnapshot = (snapshot: ProjectSnapshot): boolean => {
    const next = snapshotCursor(snapshot)
    const generation = snapshot.projectGeneration
    if (generation === undefined) return true
    if (generation <= closedGeneration || (latest && generation < latest.projectGeneration)) return false
    if (latest && generation === latest.projectGeneration &&
      (snapshot.meta.root !== latest.projectRoot || (next && next.revision <= latest.revision))) return false
    if (next) latest = next
    else if (!latest || generation > latest.projectGeneration) {
      latest = { projectRoot: snapshot.meta.root, projectGeneration: generation, revision: -1 }
    }
    return true
  }
  const openProject = async (root: string, resetNavigation: boolean): Promise<void> => {
    const revision = get().projectOpenRevision + 1
    set({ openError: null, projectOpenRevision: revision })
    const res = await api.openProject(root)
    if (revision !== get().projectOpenRevision) return
    if (res.ok && res.snapshot) {
      const current = get().snapshot
      const snapshot = acceptSnapshot(res.snapshot) ? res.snapshot : current
      if (!snapshot || snapshot.projectGeneration !== res.snapshot.projectGeneration || snapshot.meta.root !== res.snapshot.meta.root) return
      const rootPath = snapshot.meta.root
      const rawInbox = loadInbox(rootPath)
      const reconciled = reconcileInbox(rawInbox, snapshot, rootPath)
      const prevRootKey = projectRootKey(current?.meta.root)
      const switchedProject = prevRootKey !== projectRootKey(rootPath)
      set({
        snapshot,
        ...(resetNavigation ? { page: 'crux' as const, privateCodeChat: false } : {}),
        openTaskDir: null,
        taskExpandOrigin: null,
        inboxProjectRoot: rootPath,
        inbox: reconciled,
        ...(switchedProject ? { viewerTabs: [], viewerActive: null, todos: [] } : {}),
        // S0 G2：切换项目清空全部阅读会话（主进程同步清空变更信号桥监听）；
        // S0 G3：观测 scope 缓冲与健康状态一并清空（主进程 generation 兜底取消订阅）
        readingSessions: {},
        observationScopes: {},
        observationStatus: null
      })
      void get().loadTodos()
      // Main persists recents while opening. Refresh only that setting after the
      // snapshot is visible, without overwriting theme edits or a newer project.
      void api.getSettings().then((settings) => {
        if (revision !== get().projectOpenRevision || get().snapshot?.meta.root !== rootPath) return
        const refreshed = normalizeSettings(settings)
        set((state) => ({
          settings: state.settings ? { ...state.settings, recentProjects: refreshed.recentProjects } : refreshed
        }))
      }).catch(() => {
        // A failed history refresh must not turn a successful project open into a failure.
      })
    } else {
      set({ openError: res.error ?? '打开失败' })
    }
  }
  return {
    snapshot: null,
    projectOpenRevision: 0,
    settings: null,
    settingsRevision: 0,
    openError: null,
    starting: true,
    bootstrapped: false,
    pendingFocusDir: null,
    openTaskDir: null,
    openTaskArchived: false,

    setSnapshot: (snapshot, changedTasks) => {
      if (!snapshot) {
        if (latest) closedGeneration = latest.projectGeneration
        latest = null
        set({ snapshot: null, openTaskDir: null, taskExpandOrigin: null, inboxProjectRoot: null, inbox: {}, todos: [], viewerTabs: [], viewerActive: null, readingSessions: {}, observationScopes: {}, observationStatus: null })
        return
      }
      if (!acceptSnapshot(snapshot)) return
      set((state) => {
        const root = snapshot.meta.root
        const switched = state.inboxProjectRoot !== root
        const reopened = state.snapshot?.projectGeneration !== undefined && snapshot.projectGeneration !== undefined &&
          state.snapshot.projectGeneration !== snapshot.projectGeneration
        const inbox = switched ? loadInbox(root) : state.inbox
        const reconcile = !changedTasks || changedTasks.some(task => inbox[task.dirName]?.state === 'pending')
        return {
          snapshot,
          inbox: reconcile ? reconcileInbox(inbox, snapshot, root) : inbox,
          inboxProjectRoot: root,
          ...(switched ? { viewerTabs: [], viewerActive: null, todos: [] } : {}),
          ...(switched || reopened ? { openTaskDir: null, taskExpandOrigin: null, readingSessions: {}, observationScopes: {}, observationStatus: null } : {})
        }
      })
      if (!changedTasks) void get().loadTodos()
    },

    bootstrap: async () => {
      const revision = get().projectOpenRevision
      const initialNavigation = get().navigationRevision
      const initialPage = get().page
      const auxiliaryMode = get().capsuleMode || get().quickTodoMode

      const settings = normalizeSettings(await api.getSettings())
      set({ settings, starting: false })
      // 胶囊 / 速记窗口与主窗口共享主进程的项目状态，只需拉取当前快照。
      if (auxiliaryMode) {
        const snap = await api.getSnapshot()
        if (snap) get().setSnapshot(snap)
        return
      }
      const current = await api.syncProjectSnapshot?.('read')
      if (current && revision === get().projectOpenRevision) {
        if (!current.ok) throw new Error(current.error)
        if (current.snapshot) get().setSnapshot(current.snapshot)
      }
      const saved = loadLastNavigationLocation()
      const last = saved ? saved.projectRoot : settings.recentProjects[0]
      if (last && !get().snapshot && revision === get().projectOpenRevision) {
        // Automatic project attachment must not replace the default personal conversation.
        await openProject(last, false)
      }
      // 冷启动深链兜底：live 推送若早于 bootstrap 到达会被 openProjectPath 重置，
      // 所以这里统一兜底消费一次（live 已消费时 pull 返回 null，用暂存的 dir 补上）
      const pending = await api.pullPendingFocus()
      const focusDir = pending?.taskDir ?? get().pendingFocusDir
      const focusRoot = pending?.root ?? null
      if (focusDir) {
        if (focusRoot && projectRootKey(get().snapshot?.meta.root) !== projectRootKey(focusRoot)) {
          await get().openProjectPath(focusRoot)
        } else if (!focusRoot && !get().snapshot) {
          // A live focus may already have consumed the pull receipt. Read its actual
          // main-process project rather than assigning the task to a recent directory.
          await get().refresh()
        }
        if (get().snapshot && (!focusRoot || projectRootKey(get().snapshot?.meta.root) === projectRootKey(focusRoot))) {
          set({ page: 'tasks' })
          get().showTask(focusDir)
        }
        set({ pendingFocusDir: null })
      } else {
        const app = get()
        if (initialNavigation === 0 && initialPage === 'chat' && app.navigationRevision === initialNavigation && app.page === initialPage && !app.openTaskDir && !app.specDocumentTarget && !app.taskExpandOrigin) {
          const location = loadStartupNavigationLocation(app.snapshot?.meta.root ?? null, app.snapshot?.meta.developer)
          set({ page: location?.page ?? 'chat' })
        }
      }
      set({ bootstrapped: true })
    },

    openProjectPath: (root, options) => openProject(root, options?.keepPage !== true),

    pickAndOpen: async (options) => {
      const root = await api.pickProject()
      if (root) await get().openProjectPath(root, options)
    },

    closeProject: async () => {
      const revision = get().projectOpenRevision + 1
      set({ projectOpenRevision: revision })
      await api.closeProject()
      if (revision !== get().projectOpenRevision) return
      get().setSnapshot(null)
    },

    refresh: async () => {
      const revision = get().projectOpenRevision
      const current = get().snapshot
      const snap = await api.getSnapshot()
      if (snap && revision === get().projectOpenRevision && get().snapshot === current) get().setSnapshot(snap)
    },

    saveSettings: async (patch) => {
      const next = normalizeSettings(await api.setSettings(patch))
      set((state) => ({ settings: next, settingsRevision: state.settingsRevision + 1 }))
      return true
    },

    refreshSettings: async () => {
      const next = normalizeSettings(await api.getSettings())
      set((state) => ({ settings: next, settingsRevision: state.settingsRevision + 1 }))
    },

    toggleTheme: () => {
      const cur = get().settings
      if (!cur) return
      const systemDark = typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches
      const resolved = resolveThemePreference(cur.theme, systemDark)
      void get().saveSettings({ theme: nextQuickToggleTheme(resolved) })
    },

    showTask: (dirName, archived = false) => set({
      openTaskDir: dirName,
      openTaskArchived: dirName === null ? false : archived,
      ...(dirName === null ? { taskExpandOrigin: null, taskMaterialTarget: null } : {})
    })
  }
}
