import { z } from 'zod'
import { runtimeBodies } from '../../../shared/daemon-runtime'
import { requirementPredecessorSchema, requirementTaskOriginSchema } from '../../../shared/conversation-requirements'
import { runRefSchema } from '../../../shared/workflow'
import { ipcFail, IpcErrorCode } from '../../../shared/ipc-errors'
import * as acp from '../../services/acp'
import { verifyMaterialChange } from '../../services/acp/materials'
import { bindTaskSchema, configureSchema, newSessionSchema, promptOptionsSchema } from '../../services/acp/types'
import { privateNativeRead, privateNativeSend, privateNativeControl, privateNativeSession } from '../../services/private-conversations/native'
import { configurePrivateNativeSession, recoverPrivateNativeModel } from '../../services/private-conversations/configuration'
import { readRegular } from '../../services/private-conversations/files'
import { utf8 } from '../../services/private-conversations/requirement-files'
import { DaemonError } from '../errors'
import { withPrivateAcpOwner } from '../private-acp-scope'
import type { AcpCapability, DaemonCapabilityKernelPorts } from './ports'

// 导出全部 services/acp 符号，供其他能力域（如 task-execution）通过 externalize 共享唯一 ACP 单例实例，杜绝双份 sessions 状态与重复打包。
export * from '../../services/acp'

const WORKFLOW_ORIGIN_CHECKER_KEY = Symbol.for('crux.managedWorkflowOriginChecker')

export async function install(ports: DaemonCapabilityKernelPorts): Promise<AcpCapability> {
  // 注入跨能力域的工作流来源核对钩子，避免 services/acp.ts 静态/动态捆绑 workflow-desktop。
  ;(globalThis as Record<symbol, unknown>)[WORKFLOW_ORIGIN_CHECKER_KEY] = async (root: string, sessionId: string): Promise<boolean> => {
    const taskExec = await ports.ensureCapability('task-execution')
    return taskExec.isManagedWorkflowOrigin(root, sessionId, undefined, true)
  }

  return {
    id: 'acp',
    listOwnedAcpSessionFacts: () => acp.listOwnedAcpSessionFacts(),
    listAcpSessionsForReset(root, limit) {
      const result = acp.listAcpSessions(root, limit)
      return result.ok ? { ...result, sessions: result.sessions.map(session => ({ ...session, events: [] })) } : result
    },
    preparePlatformAcpLaunch(root, engine) {
      return acp.preparePlatformAcpLaunch(root, engine as Parameters<typeof acp.preparePlatformAcpLaunch>[1])
    },
    routeWatcherEvent(root, path, event) {
      acp.routeWatcherEvent(root, path, event)
    },
    async verifyMaterialChangeAndEmit(root, generation, path, event) {
      const material = await verifyMaterialChange(root, generation, path, event)
      if (material && !ports.isClosed()) {
        ports.assertOwner()
        acp.emitAcpMaterialChange(material)
      }
    },
    async cancelActiveSessions() {
      await Promise.allSettled(
        acp.listOwnedAcpSessionFacts()
          .filter(session => session.turnActive || session.accepting || session.pendingPermission)
          .map(session => acp.cancelAcpSession(session.projectRoot, session.sessionId))
      )
    },
    closeAdmission() {
      acp.closeAcpAdmission()
    },
    async quiesce(tier) {
      await acp.quiesceAcp(tier)
    },
    async shutdown() {
      await acp.shutdownAcp()
    },
    async dispatchRuntime(method, raw, root) {
      const valid = (): boolean => {
        ports.assertOwner()
        ports.assertReady()
        ports.assertWorkspaceAdmission(root, method)
        return !ports.isClosed()
      }
      const connection = async <T extends { ok: boolean }>(target: { sessionId?: string; profileId?: string }, action: () => Promise<T>): Promise<T> => {
        const taskExec = await ports.ensureCapability('task-execution')
        return taskExec.withOrdinaryConnectionAdmission(root, target, action)
      }
      const isManagedOrigin = async (sessionId: string): Promise<boolean> => {
        const taskExec = await ports.ensureCapability('task-execution')
        return taskExec.isManagedWorkflowOrigin(root, sessionId, undefined, true)
      }

      switch (method) {
        case 'runtime.privateRead': {
          const input = runtimeBodies[method].parse(raw)
          return withPrivateAcpOwner(input, async () => {
            if (input.operation !== 'updates' && input.operation !== 'receipt') return privateNativeRead(input)
            const session = await privateNativeSession(input)
            if (!session.ok) return session
            if (input.operation === 'receipt') {
              if (!input.requestId) return ipcFail(IpcErrorCode.InvalidArg, '需要原消息身份')
              const receipt = ports.runtimeCommands.inspect('@profile', input.requestId)
              const request = session.session.privateConversation?.request
              return {
                ok: true,
                state: request?.id === input.requestId && request.sent ? 'sent' : receipt.state,
                ...(request?.id === input.requestId && request.sent ? { turnId: request.turnId } : {}),
                receipt,
                session: session.session
              }
            }
            const page = ports.events.catchUp(input.root, input.after ?? null, 100)
            return {
              ok: true,
              ...page,
              events: page.events.filter(event => event.payload && typeof event.payload === 'object' && 'sessionId' in event.payload && (event.payload as { sessionId?: unknown }).sessionId === input.sessionId),
              session: session.session
            }
          })
        }
        case 'runtime.privateSend': {
          const input = runtimeBodies[method].parse(raw)
          return withPrivateAcpOwner(input, () => privateNativeSend(input, valid))
        }
        case 'runtime.privateConfigure':
          return configurePrivateNativeSession(raw, valid)
        case 'runtime.privateRecoverModel':
          return recoverPrivateNativeModel(raw, valid)
        case 'runtime.privateCancel': {
          const input = runtimeBodies[method].parse(raw)
          return withPrivateAcpOwner(input, () => privateNativeControl('cancel', input))
        }
        case 'runtime.privateEnd': {
          const input = runtimeBodies[method].parse(raw)
          return withPrivateAcpOwner(input, () => privateNativeControl('end', input))
        }
        case 'runtime.privateRespond': {
          const input = runtimeBodies[method].parse(raw)
          return withPrivateAcpOwner(input, () => privateNativeControl('respond', input))
        }
        case 'runtime.agents':
          return acp.listAcpAgents(runtimeBodies[method].parse(raw).refresh)
        case 'runtime.setup':
          return acp.setupAcpRuntime(runtimeBodies[method].parse(raw).runtimeId)
        case 'runtime.setupStatus':
          return acp.getAcpRuntimeSetupStatus(runtimeBodies[method].parse(raw).runtimeId)
        case 'runtime.probe':
          return acp.testAcpRuntimeConnection(runtimeBodies[method].parse(raw).runtimeId)
        case 'runtime.profiles':
          return acp.listAcpProfiles(root)
        case 'runtime.sessions': {
          const result = acp.listAcpSessions(root, runtimeBodies[method].parse(raw).limit)
          return result.ok ? { ...result, sessions: result.sessions.map(session => ({ ...session, events: [] })) } : result
        }
        case 'runtime.historySession':
          return acp.getAcpHistorySession(root, runtimeBodies[method].parse(raw).sessionId)
        case 'runtime.historyEvents': {
          const request = runtimeBodies[method].parse(raw)
          return acp.getAcpHistoryEvents(root, request.sessionId, request.input)
        }
        case 'runtime.piImage': {
          const request = runtimeBodies[method].parse(raw)
          return acp.getAcpPiImage(root, request.sessionId, request.imageId)
        }
        case 'runtime.profileSave':
          return acp.saveAcpProfile(root, runtimeBodies[method].parse(raw).input)
        case 'runtime.profileDelete':
          return acp.deleteAcpProfile(root, runtimeBodies[method].parse(raw).profileId)
        case 'runtime.historyUpdate': {
          const request = runtimeBodies[method].parse(raw)
          return acp.updateAcpHistorySession(root, request.sessionId, request.input, valid)
        }
        case 'runtime.historyDeletePreview':
          return acp.previewAcpHistoryDeletion(root, runtimeBodies[method].parse(raw).sessionId, valid)
        case 'runtime.historyDelete': {
          const request = runtimeBodies[method].parse(raw)
          return acp.deleteAcpHistorySession(root, request.sessionId, request.input.token, valid)
        }
        case 'runtime.historyRegenerateTitle':
          return acp.regenerateAcpHistoryTitle(root, runtimeBodies[method].parse(raw).sessionId, valid)
        case 'runtime.historyRetry':
          return acp.retryAcpHistorySession(root, runtimeBodies[method].parse(raw).sessionId)
        case 'runtime.handoffPreview': {
          const request = runtimeBodies[method].parse(raw)
          if (await isManagedOrigin(request.sessionId)) return ipcFail(IpcErrorCode.Conflict, '请先停止托管工作流，再接续此会话')
          return acp.previewAcpSessionHandoff(root, request.sessionId, request.input, valid)
        }
        case 'runtime.handoffCreate': {
          const request = runtimeBodies[method].parse(raw)
          if (await isManagedOrigin(request.sessionId)) return ipcFail(IpcErrorCode.Conflict, '请先停止托管工作流，再接续此会话')
          return connection({ sessionId: request.sessionId }, () => acp.createAcpSessionHandoff(root, request.sessionId, request.input, valid))
        }
        case 'runtime.handoffStatus': {
          const request = runtimeBodies[method].parse(raw)
          return acp.getAcpSessionHandoff(root, request.sessionId, request.operationId)
        }
        case 'runtime.handoffCancel': {
          const request = runtimeBodies[method].parse(raw)
          return acp.cancelAcpSessionHandoff(root, request.sessionId, request.input)
        }
        case 'runtime.new': {
          const parsed = runtimeBodies[method].parse(raw)
          const input = z.object({
            profileId: z.string().optional(),
            predecessor: requirementPredecessorSchema.optional(),
            predecessorRun: runRefSchema.optional()
          }).passthrough().parse(parsed.input)
          if (Boolean(input.predecessor) !== Boolean(input.predecessorRun)) throw new DaemonError('E_INVALID_ARG', '后继执行需要原任务与原运行的完整身份')
          return connection({ profileId: input.profileId }, async () => {
            const target = newSessionSchema.parse(parsed.input)
            if (target.taskDir) {
              const data = z.object({ meta: z.object({ conversationRequirement: z.unknown().optional() }).passthrough().nullish() }).passthrough()
                .parse(JSON.parse(utf8(readRegular(root, `.trellis/tasks/${target.taskDir}/task.json`, 512 * 1024).bytes)))
              if (data.meta?.conversationRequirement !== undefined) {
                const original = requirementTaskOriginSchema.parse(data.meta.conversationRequirement)
                if (original.predecessor && (!input.predecessor || !input.predecessorRun || JSON.stringify(original.predecessor) !== JSON.stringify(input.predecessor))) {
                  throw new DaemonError('E_DENIED', '后继任务缺少经核验的原运行身份')
                }
                if (!original.predecessor && input.predecessor) throw new DaemonError('E_DENIED', '原任务没有此后继身份')
              } else if (input.predecessor) {
                throw new DaemonError('E_DENIED', '普通任务没有此后继身份')
              }
            } else if (input.predecessor) {
              throw new DaemonError('E_DENIED', '后继运行缺少目标任务')
            }
            if (input.predecessor && input.predecessorRun) {
              const taskExec = await ports.ensureCapability('task-execution')
              await taskExec.checkRequirementPredecessor(root, input.predecessor, input.predecessorRun)
            }
            return acp.newAcpSession(root, parsed.input)
          })
        }
        case 'runtime.prompt': {
          const parsed = runtimeBodies[method].parse(raw)
          const options = parsed.options === undefined ? undefined : promptOptionsSchema.parse(parsed.options)
          const taskExec = await ports.ensureCapability('task-execution')
          return taskExec.withOrdinaryWorkflowAdmission(root, parsed.sessionId, options?.expectedConnectionGeneration, admitted =>
            acp.promptAcpSession(root, parsed.sessionId, parsed.text, options, () => valid() && admitted()))
        }
        case 'runtime.cancel':
          return acp.cancelAcpSession(root, runtimeBodies[method].parse(raw).sessionId)
        case 'runtime.end': {
          const request = runtimeBodies[method].parse(raw)
          if (await isManagedOrigin(request.sessionId)) return ipcFail(IpcErrorCode.Conflict, '请先停止托管工作流，再结束关联会话')
          return acp.killAcpSession(root, request.sessionId)
        }
        case 'runtime.resume': {
          const request = runtimeBodies[method].parse(raw)
          return connection(request, () => acp.resumeAcpSession(root, request.sessionId))
        }
        case 'runtime.configure': {
          const request = runtimeBodies[method].parse(raw)
          return connection(request, () => acp.configureAcpSession(root, request.sessionId, configureSchema.parse(request.input)))
        }
        case 'runtime.recover': {
          const request = runtimeBodies[method].parse(raw)
          return connection(request, () => acp.recoverAcpSessionModel(root, request.sessionId, request.input, valid))
        }
        case 'runtime.bind': {
          const request = runtimeBodies[method].parse(raw)
          if (await isManagedOrigin(request.sessionId)) return ipcFail(IpcErrorCode.Conflict, '请先停止托管工作流，再更改会话绑定')
          return acp.bindAcpSessionTask(root, request.sessionId, bindTaskSchema.parse(request.input), valid)
        }
        case 'runtime.permission': {
          const request = runtimeBodies[method].parse(raw)
          return acp.respondAcpPermission(root, request.requestId, request.optionId)
        }
        case 'runtime.watcher': {
          const request = runtimeBodies[method].parse(raw)
          acp.routeWatcherEvent(root, request.path, request.event)
          return null
        }
        case 'runtime.notify': {
          acp.routeNotifyRail(root, runtimeBodies[method].parse(raw).text)
          return null
        }
        case 'runtime.materialChange': {
          const request = z.object({
            projectRoot: z.literal(root),
            relativePath: z.string().min(1).max(8192),
            kind: z.enum(['add', 'change', 'unlink'])
          }).passthrough().parse(runtimeBodies[method].parse(raw).material)
          acp.emitAcpMaterialChange(request as unknown as Parameters<typeof acp.emitAcpMaterialChange>[0])
          return null
        }
        case 'runtime.timeline': {
          const request = z.object({
            kind: z.enum(['session-status', 'diagnostic', 'material-change', 'jira-sync']),
            text: z.string().max(32000),
            payload: z.record(z.string(), z.unknown()).optional(),
            taskDir: z.string().max(200).optional()
          }).strict().parse(runtimeBodies[method].parse(raw).input)
          acp.emitTrellisTimeline(root, request.kind, request.text, request.payload, request.taskDir)
          return null
        }
        default:
          throw new DaemonError('E_INVALID_ARG', 'Unsupported ACP runtime method.')
      }
    }
  }
}
