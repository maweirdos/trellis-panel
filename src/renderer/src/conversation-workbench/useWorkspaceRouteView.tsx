import { AlertTriangle, Check, CloudDownload, CloudUpload, GitCommitHorizontal, GitMerge, GitPullRequest, Loader2 } from 'lucide-react'
import { useMemo, type JSX } from 'react'
import { api } from '@/api'
import type { WorkspaceDeliveryHoverPreview, WorkspaceDeliveryModel } from '@workspace/workspace-host'
import {
  buildRoute,
  previewSteps,
  routeFiles,
  type RouteFile,
  type RouteModel,
  type RouteRange,
  type RouteStopId,
  type SessionPaths,
} from './workspaceRouteModel'
import type { WorkspaceRouteActions, WorkspaceRouteEntry } from './workspaceRouteStore'

export interface RouteAction {
  readonly id: string
  readonly label: string
  /** The stop this brings the code to; its button sits in that stop's row. */
  readonly at: RouteStopId
  readonly tone: 'primary' | 'soft' | 'danger'
  readonly busy: boolean
  /** Stops the code moves when this runs. */
  readonly preview: number
  /** The step continues in the map, under this stop, instead of ending with the press. */
  readonly opens?: RouteStopId
  readonly run: () => void
}

export interface RouteStep {
  readonly icon: JSX.Element
  readonly label: string
  readonly meta?: string
  readonly tone?: 'danger' | 'warning' | 'success'
  /** The one action that moves the code forward from here; also part of `offers`. */
  readonly primary?: RouteAction
  /** The primary action needs a commit message first. */
  readonly composes: boolean
}

export interface WorkspaceRouteView {
  readonly model: RouteModel
  readonly files: readonly RouteFile[]
  readonly range: RouteRange
  readonly visible: readonly RouteFile[]
  readonly selected: ReadonlySet<string>
  readonly canCommit: boolean
  /** Files may be discarded or set aside. */
  readonly canShelve: boolean
  readonly step: RouteStep
  /** Everything the stops offer right now, each at the stop it leads to. */
  readonly offers: readonly RouteAction[]
  /** Commits already waiting to be pushed while newer changes hold the main step. */
  readonly pending: RouteStep | null
}

const ICON = 15

const deliveryStop = (preview: WorkspaceDeliveryHoverPreview | undefined): RouteStopId => (preview === 'adopt' || preview === 'conflict' ? 'local' : 'remote')

function deliveryStep(delivery: WorkspaceDeliveryModel, files: number): RouteStep {
  const { primaryAction: primary, settledStatus: settled } = delivery
  if (primary) {
    const warns = primary.statusTone === 'danger' || primary.statusTone === 'warning'
    return {
      icon: warns ? <AlertTriangle size={ICON} aria-hidden="true" /> : primary.hoverPreview === 'push' ? <CloudUpload size={ICON} aria-hidden="true" /> : <GitMerge size={ICON} aria-hidden="true" />,
      label: primary.statusLabel,
      meta: primary.statusMeta,
      tone: primary.statusTone === 'neutral' ? undefined : primary.statusTone,
      primary: {
        id: 'delivery', label: primary.buttonLabel, at: deliveryStop(primary.hoverPreview), tone: primary.buttonTone, busy: Boolean(primary.busy),
        preview: previewSteps(primary.hoverPreview), run: primary.onExecute,
      },
      composes: false,
    }
  }
  return {
    icon: settled?.tone === 'success' ? <Check size={ICON} className="my-check-draw" aria-hidden="true" /> : <GitCommitHorizontal size={ICON} aria-hidden="true" />,
    label: settled?.label ?? (files > 0 ? '改动' : '没有改动'),
    meta: settled?.trailing ?? (files > 0 ? `${files} 个文件` : undefined),
    tone: settled?.tone === 'success' ? 'success' : undefined,
    composes: false,
  }
}

export function useWorkspaceRouteView(input: {
  readonly entry: WorkspaceRouteEntry
  readonly actions: WorkspaceRouteActions
  readonly repoPath: string | undefined
  readonly paths: SessionPaths
  readonly delivery: WorkspaceDeliveryModel | undefined
  readonly readOnly: boolean
  readonly onHandOff?: (text: string) => void
}): WorkspaceRouteView {
  const { entry, actions, repoPath, paths, delivery, readOnly, onHandOff } = input
  const { project, route, pull, busy } = entry
  const files = useMemo(() => routeFiles(project, repoPath, paths), [paths, project, repoPath])
  const isolated = delivery?.flow.isWorktree ? delivery.flow.state : null
  const model = useMemo(() => buildRoute({ files, route, pull, isolated, staging: entry.staging }), [entry.staging, files, isolated, pull, route])

  const owned = files.some(file => file.session)
  // Bringing a copy back takes every file in it, so there is nothing to narrow down and none may be out of sight.
  const range: RouteRange = delivery ? 'all' : entry.range && (entry.range === 'all' || files.some(file => (entry.range === 'turn' ? file.turn : file.session)))
    ? entry.range
    : owned ? 'session' : 'all'
  const visible = useMemo(() => {
    const inRange = files.filter(file => range === 'all' || (range === 'turn' ? file.turn : file.session))
    return inRange.sort((a, b) => Number(b.session) - Number(a.session))
  }, [files, range])
  const selected = useMemo(() => new Set(
    files.filter(file => entry.picked.get(file.path) ?? (range === 'turn' ? file.turn : file.session)).map(file => file.path),
  ), [entry.picked, files, range])

  const snapshot = project?.git.available ? project.git.snapshot : undefined
  const canWrite = Boolean(project?.gitWrite.available && snapshot && !snapshot.operation && !snapshot.conflicts && !readOnly)
  const canCommit = canWrite && !delivery && files.length > 0
  const canShelve = canWrite && Boolean(snapshot?.head)

  const holdsLocal = !delivery && canWrite && Boolean(route?.remote) && Boolean(route?.local.count)
  const beyond = model.stops.some(stop => stop.id === 'pull')
  const extras = useMemo<readonly RouteAction[]>(() => {
    if (delivery) {
      return (delivery.primaryAction?.alternatives ?? []).map(item => ({
        id: item.id, label: item.label, at: deliveryStop(item.hoverPreview), tone: 'soft', busy: false, preview: previewSteps(item.hoverPreview), run: item.onSelect,
      }))
    }
    if (!route || !canWrite) return []
    const from = model.stops[model.current]?.id
    const steps = (id: RouteStopId): number => Math.max(0, model.stops.findIndex(stop => stop.id === id) - model.current)
    const list: RouteAction[] = []
    if (route.published) {
      list.push({ id: 'pull', label: route.behind > 0 ? `拉取 ${route.behind}` : '拉取', at: 'remote', tone: 'soft', busy: busy === 'pull' || busy === 'fetch', preview: 0, run: () => void actions.pullRemote() })
    }
    if (holdsLocal) list.push({ id: 'push', label: '推送', at: 'remote', tone: from === 'local' ? 'primary' : 'soft', busy: busy === 'push', preview: from === 'local' ? 1 : 0, run: () => void actions.push() })
    if (beyond && !pull && !entry.pullIssue && (route.local.count || route.pushed.count)) {
      list.push({
        id: 'create-pr', label: '创建 PR', at: 'pull', tone: from === 'remote' ? 'primary' : 'soft', busy: busy === 'create-pr', preview: from === 'source' ? 0 : steps('pull'), opens: 'pull',
        run: () => {
          if (!route.local.count) actions.openForm('create-pr')
          else void actions.push().then(ok => { if (ok) actions.openForm('create-pr') })
        },
      })
    }
    return list
  }, [actions, beyond, busy, canWrite, delivery, entry.pullIssue, holdsLocal, model, pull, route])

  const step = useMemo<RouteStep>(() => {
    if (delivery) return deliveryStep(delivery, files.length)
    const current = model.stops[model.current]?.id
    const none = { composes: false } as const
    const offered = (id: string): RouteAction | undefined => extras.find(item => item.id === id)
    if (!project || !model.known) return { ...none, icon: <GitCommitHorizontal size={ICON} aria-hidden="true" />, label: entry.error ? '未读到改动' : '读取改动…' }
    if (snapshot?.conflicts || snapshot?.operation) return { ...none, icon: <AlertTriangle size={ICON} aria-hidden="true" />, label: '合并未完成', tone: 'danger' }
    if (route?.behind && current !== 'source') {
      return { ...none, icon: <CloudDownload size={ICON} aria-hidden="true" />, label: '远端有新提交', meta: `${route.behind} 个`, ...(route.local.count ? {} : { primary: offered('pull') }) }
    }
    if (current === 'source') {
      return {
        icon: <GitCommitHorizontal size={ICON} aria-hidden="true" />,
        label: '待提交',
        meta: files.length > selected.size ? `${selected.size} / ${files.length} 个文件` : `${files.length} 个文件`,
        composes: canCommit,
        ...(canCommit ? { primary: { id: 'commit', label: '提交', at: 'local', tone: 'primary', busy: busy === 'commit', preview: 1, run: () => void actions.commit([...selected], false) } } : {}),
      }
    }
    if (current === 'local' && route?.local.count) {
      return { ...none, icon: <CloudUpload size={ICON} aria-hidden="true" />, label: route.remote ? '待推送' : '已提交', meta: `${route.local.count} 个提交`, primary: offered('push') }
    }
    if (pull?.state === 'merged') {
      return { ...none, icon: <Check size={ICON} className="my-check-draw" aria-hidden="true" />, label: '已合并', meta: `PR #${pull.number}`, tone: 'success',
        ...(canWrite && snapshot?.clean && snapshot.branches.some(branch => branch.name === pull.base && !branch.worktree) ? {
          primary: { id: 'switch-base', label: `切回 ${pull.base}`, at: 'base', tone: 'soft', busy: busy === 'branch-switch', preview: 0, run: () => void actions.switchBranch(pull.base) },
        } : {}) }
    }
    if (pull) {
      const failed = pull.checks.filter(check => check.outcome === 'failed')
      const pending = pull.checks.filter(check => check.outcome === 'pending')
      const open: RouteAction = { id: 'open-pr', label: '查看', at: 'pull', tone: 'soft', busy: false, preview: 0, run: () => void api.openExternal?.(pull.url) }
      if (failed.length > 0) {
        return {
          ...none, icon: <AlertTriangle size={ICON} aria-hidden="true" />, label: '检查失败', meta: failed[0].name, tone: 'danger',
          primary: onHandOff ? {
            ...open, id: 'fix', label: '修复', tone: 'danger',
            run: () => onHandOff(`PR #${pull.number} 的检查没有通过：${failed.map(check => check.name).join('、')}。请查看失败日志并修复。\n${failed.map(check => check.url).filter(Boolean).join('\n') || pull.url}`),
          } : open,
        }
      }
      return { ...none, icon: <GitPullRequest size={ICON} aria-hidden="true" />, label: pending.length > 0 ? '检查进行中' : pull.state === 'draft' ? '草稿 PR' : '等待合并', meta: `PR #${pull.number}`, primary: open }
    }
    if (current === 'remote' && offered('create-pr')) {
      return { ...none, icon: <GitPullRequest size={ICON} aria-hidden="true" />, label: '可创建 PR', meta: `${route?.pushed.count ?? 0} 个提交`, primary: offered('create-pr') }
    }
    return { ...none, icon: <Check size={ICON} aria-hidden="true" />, label: '没有改动' }
  }, [actions, busy, canCommit, canWrite, delivery, entry.error, extras, files.length, model, onHandOff, project, pull, route, selected, snapshot])

  const offers = useMemo(() => {
    const { primary } = step
    return primary && !step.composes && !extras.some(item => item.id === primary.id) ? [...extras, primary] : extras
  }, [extras, step])

  const waiting = holdsLocal && model.stops[model.current]?.id === 'source' ? route?.local.count ?? 0 : 0
  const pending = useMemo<RouteStep | null>(() => (waiting > 0 ? {
    icon: <CloudUpload size={ICON} aria-hidden="true" />,
    label: '待推送',
    meta: `${waiting} 个提交`,
    primary: extras.find(item => item.id === 'push'),
    composes: false,
  } : null), [extras, waiting])

  return { model, files, range, visible, selected, canCommit, canShelve, step, offers, pending }
}

export function StepSpinner(): JSX.Element {
  return <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" />
}
