import { app, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { DaemonError } from '../platform/errors'
import { profileRoot } from '../platform/storage-paths'
import { ipcEvent, ipcInvoke } from '../../shared/ipc-channels'
import type { IpcFail } from '../../shared/ipc-errors'
import {
  collaborationControlSchema, collaborationListSchema, collaborationStartSchema,
  type CollaborationRun,
} from '../../shared/model-collaboration'
import { observeConversationWorkspace, runtimeCall } from '../services/daemon-client/runtime'
import { cruxStableWorkspaceGeneration, cruxWorkspaceStatus } from '../services/crux/connection-service'
import { handle } from './registry'

type Scope = { root: string; matchesRoot(value: unknown): boolean; isCurrent(): boolean }
type Capture = (event: IpcMainInvokeEvent, cwd: string) => Scope | IpcFail

export function registerModelCollaborationIpc(getMain: () => BrowserWindow | null, capture: Capture): void {
  let current: { key: string; stop(): void; refresh(): void } | undefined
  function observe(event: IpcMainInvokeEvent, scope: Scope, ticket?: string): void {
    const key = JSON.stringify([event.sender.id, event.frameId, scope.root, ticket])
    if (current?.key === key) {
      current.refresh()
      return
    }
    current?.stop()
    let idle: ReturnType<typeof setTimeout>
    let wake: ReturnType<typeof setTimeout> | undefined
    const refresh = (): void => {
      clearTimeout(idle)
      idle = setTimeout(stop, 30_000)
      idle.unref()
    }
    const release = observeConversationWorkspace(scope.root, () => {
      if (!scope.isCurrent()) {
        stop()
        return false
      }
      wake ??= setTimeout(() => {
        wake = undefined
        if (scope.isCurrent()) getMain()?.webContents.send(ipcEvent.collaborationChanged)
      }, ticket ? 450 : 90)
      return true
    })
    function stop(): void {
      clearTimeout(idle)
      clearTimeout(wake)
      release()
      if (current?.stop === stop) current = undefined
    }
    current = { key, stop, refresh }
    refresh()
  }
  const operations = [
    [ipcInvoke.conversation.collaborationStart, collaborationStartSchema],
    [ipcInvoke.conversation.collaborationList, collaborationListSchema],
    [ipcInvoke.conversation.collaborationControl, collaborationControlSchema],
  ] as const
  for (const [channel, schema] of operations) {
    handle(channel, async (event, raw: unknown, ...extra: unknown[]) => {
      const parsed = schema.safeParse(raw)
      if (!parsed.success || extra.length) return { ok: false, error: '请核对协作分工、执行目标和依赖关系。' }
      const input = parsed.data
      const scope = capture(event, input.cwd)
      if (!('root' in scope)) return scope
      if (!scope.matchesRoot(input.cwd)) return { ok: false, error: '请先选择并授权本次协作的工程目录。' }
      const generation = cruxStableWorkspaceGeneration()
      const valid = (): boolean => scope.isCurrent() && (!input.team && !input.personal || generation === cruxStableWorkspaceGeneration())
      let submitted = false
      try {
        if (input.personal) {
          const context = await cruxWorkspaceStatus()
          if (input.team || context.state !== 'local' || context.actorId !== input.personal.actorId) {
            throw Error('请在原个人工作区打开任务。')
          }
        }
        const ticket = input.team
          ? await (await import('../services/model-collaboration/team')).resolveCollaborationTeam(profileRoot(app), input, valid)
          : undefined
        if (!valid()) throw Error('页面或任务已变化，请重新核对。')
        submitted = 'commandId' in input
        const value = 'plan' in input
          ? await runtimeCall<CollaborationRun, 'runtime.collaborationStart'>(scope.root, 'runtime.collaborationStart', { ...input, ticket }, input.commandId, valid)
          : channel === ipcInvoke.conversation.collaborationControl
            ? await submitControl()
            : await runtimeCall<CollaborationRun[], 'runtime.collaborationList'>(scope.root, 'runtime.collaborationList', { ...input, ticket }, undefined, valid)
        async function submitControl(): Promise<CollaborationRun> {
          const control = collaborationControlSchema.parse(input)
          return runtimeCall<CollaborationRun, 'runtime.collaborationControl'>(input.cwd, 'runtime.collaborationControl', { ...control, ticket }, control.commandId, valid)
        }
        if (!valid()) throw Error('页面或任务已变化，请回原工作区查看执行记录。')
        const runs = Array.isArray(value) ? value : [value]
        if (runs.some(run => ['preparing', 'running', 'waiting', 'stopping'].includes(run.status))) {
          observe(event, { ...scope, isCurrent: valid }, ticket)
        }
        return { ok: true, value }
      } catch (error) {
        const unconfirmed = submitted && (!(error instanceof DaemonError) || error.outcome !== 'not-admitted')
        return { ok: false, unconfirmed, error: error instanceof Error ? error.message.slice(0, 500) : '协作状态暂时不可用，请核对原执行记录。' }
      }
    })
  }
}
