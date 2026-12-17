import type { ConversationUsageLimitRecovery } from '../../../shared/conversation/command-runtime'
import { isDaemonOutdatedError, summarizeFeedbackMessage } from '../my/FeedbackNotice'
import type { ComposerDockedNotice } from './ComposerDockedTray'
import type { ThreadSessionState } from './threadSessionMachine'
import type { ConversationApplyResult, ConversationRun, ConversationThreadProjection } from './threadProjectionModel'
import type { ComposerModel } from './useComposerSend'
import type { PendingThreadChangeRecord } from './workbench-persistence'

export interface FailedRunIssueSummary {
  readonly title: string
  readonly description?: string
  readonly reason: string
  readonly tone?: 'error' | 'warning'
  readonly uncertain?: boolean
  readonly actionKind: 'none' | 'retry' | 'handoff' | 'settings' | 'refresh' | 'check'
  readonly actionLabel?: string
}

export interface ThreadDockedNoticeInput {
  readonly hasIpc: boolean
  readonly sessionState: ThreadSessionState
  readonly readError: string | undefined
  readonly suppressReadError: boolean
  readonly composerDraftInMemory: boolean
  readonly composerHasDraftContent: boolean
  readonly composerHasSendableContent: boolean
  readonly composerHasAttachments: boolean
  readonly controlFailure: Extract<ConversationApplyResult, { ok: false }> | undefined
  readonly suppressControlFailure: boolean
  readonly pendingControlCheck: boolean
  readonly canCrossRuntimeHandoff: boolean
  readonly handoffPending: boolean
  readonly selectedModel: ComposerModel | null
  readonly threadModel: ComposerModel | null
  readonly resumableRunId: string | null
  readonly projection: ConversationThreadProjection | undefined
  readonly sideChatFailure: { readonly commandId?: string; readonly reason: string; readonly uncertain?: boolean } | undefined
  readonly sideChatPending: boolean
  readonly sideInputFailure: { readonly owner: string; readonly reason: string } | undefined
  readonly panelKey: string | null
  readonly currentCleanup: { readonly threadId: string; readonly commandId: string; readonly reason: string } | undefined
  readonly dismissedRollbackUnrestoredId: string | null
  readonly usageLimitRecovery: ConversationUsageLimitRecovery | null
  readonly usageLimitRemainingSeconds: number | null
  readonly usageLimitActionPending: boolean
  readonly runModel: string | undefined
  readonly latestRun: ConversationRun | undefined
  readonly failedRunIssue: FailedRunIssueSummary | null | undefined
  readonly dismissedFailedRunId: string | null
  readonly recoveringRunId: string | null
  readonly activeBackgroundManageError: boolean
  readonly pendingChange: PendingThreadChangeRecord | undefined
  readonly cleanupPending: boolean
  readonly managementError: string
  readonly activeSidebarListError: boolean
  readonly hasSidebarItems: boolean
  readonly listError: string
  readonly hasTarget: boolean
  readonly acpSelection: boolean
  readonly writable: boolean
  readonly runtimeLabelFor: (instanceId: string) => string
  readonly onReload: () => void
  readonly onOpenMachines: () => void
  readonly onCheckControlCommand: (commandId: string) => void
  readonly onDismissControlFailure: () => void
  readonly onCrossRuntimeHandoff: (mode: 'send' | 'continue') => void
  readonly onRevertRuntime: () => void
  readonly onCheckSideChat: () => void
  readonly onClearSideChatFailure: () => void
  readonly onDismissSideInputFailure: () => void
  readonly onCheckSideCleanup: (threadId: string, commandId: string) => void
  readonly onDismissRollbackUnrestored: (requestId: string) => void
  readonly onRetryUsageLimitNow: () => void
  readonly onCancelUsageLimit: () => void
  readonly onFailedRunAction: (runId: string) => void
  readonly onDismissFailedRun: (runId: string) => void
  readonly onRefreshThreadList: () => void
  readonly onRetryThreadChange: () => void
  readonly onClearPendingChange: () => void
  readonly onRetryList: () => void
  readonly onDismissListError: () => void
}

/**
 * 纯派生：按 P0（底座阻塞）→ P1（控制/接力/侧聊/回滚）→ P2（限流/回合失败/后台管理）→ P3（环境提示）
 * 将 `ThreadSessionState` 映射为单一底部帽檐通知，零散落正则、零隐式分支。
 */
export function deriveThreadDockedNotice(input: ThreadDockedNoticeInput): ComposerDockedNotice | null {
  if (!input.hasIpc) {
    return {
      id: 'chassis:no-ipc',
      priority: 'chassis',
      tone: 'error',
      title: '请在 crux 桌面端使用原生对话',
    }
  }

  if (input.readError && !input.suppressReadError) {
    const daemonOutdated = isDaemonOutdatedError(input.readError)
    const summarized = summarizeFeedbackMessage(input.readError)
    return {
      id: `chassis:read:${daemonOutdated ? 'outdated' : 'error'}`,
      priority: 'chassis',
      tone: 'error',
      title: daemonOutdated ? '后台服务版本不一致' : '无法读取会话',
      description: summarized.summary,
      diagnostic: summarized.diagnostic ?? input.readError,
      ...(daemonOutdated ? {
        secondaryAction: {
          label: '运行状态',
          onClick: input.onOpenMachines,
        },
      } : {}),
      action: {
        label: '重新读取',
        onClick: input.onReload,
      },
    }
  }

  if (input.composerDraftInMemory) {
    return {
      id: 'draft:in-memory',
      tone: 'warning',
      title: input.composerHasDraftContent ? '当前草稿仅在本次打开期间保留' : '草稿没能从本机清掉',
      description: input.composerHasDraftContent
        ? '本机存储暂时无法写入。关窗前请复制草稿。'
        : '清空操作未保存，重开应用时可能恢复旧草稿。',
    }
  }

  if (input.controlFailure && !input.suppressControlFailure) {
    const { controlFailure } = input
    const summarized = summarizeFeedbackMessage(controlFailure.reason)
    const conciseTitle = !controlFailure.uncertain
      && summarized.summary
      && summarized.summary.length <= 44
      && !/\n/.test(summarized.summary)
      ? summarized.summary
      : undefined
    const canRecoverByHandoff = Boolean(
      !controlFailure.uncertain
      && input.canCrossRuntimeHandoff
      && input.selectedModel
      && !input.composerHasAttachments
      && controlFailure.recovery?.kind === 'handoff'
      && (input.resumableRunId !== null || input.composerHasSendableContent),
    )
    const handoffMode = input.resumableRunId !== null && !input.composerHasSendableContent ? 'continue' : 'send'
    return {
      id: `control:${controlFailure.commandId ?? controlFailure.reason}`,
      tone: controlFailure.uncertain ? 'warning' : 'error',
      title: controlFailure.uncertain ? '操作结果待核对' : (conciseTitle ?? '会话操作未完成'),
      diagnostic: controlFailure.reason,
      ...(controlFailure.uncertain && controlFailure.commandId ? {
        action: {
          label: input.pendingControlCheck ? '正在查询…' : '查询回执',
          loading: input.pendingControlCheck,
          onClick: () => input.onCheckControlCommand(controlFailure.commandId!),
        },
      } : canRecoverByHandoff ? {
        action: {
          label: input.handoffPending ? '正在接力…' : (handoffMode === 'continue' ? '接力继续' : '接力发送'),
          loading: input.handoffPending,
          onClick: () => input.onCrossRuntimeHandoff(handoffMode),
        },
        onDismiss: input.onDismissControlFailure,
      } : {
        onDismiss: input.onDismissControlFailure,
      }),
    }
  }

  if (input.sessionState.phase === 'handoff_confirm') {
    const { sourceInstanceId, targetInstanceId, targetModelId, mode, confirmHint } = input.sessionState
    const sourceRuntimeLabel = input.runtimeLabelFor(sourceInstanceId)
    const targetRuntimeLabel = input.runtimeLabelFor(targetInstanceId)
    const revertAction = input.threadModel ? {
      label: `切回 ${sourceRuntimeLabel}`,
      disabled: input.handoffPending,
      onClick: input.onRevertRuntime,
    } : undefined
    if (mode === 'blocked_attachments') {
      return {
        id: `cross-runtime-att:${targetInstanceId}`,
        tone: 'warning',
        title: '跨引擎接力暂不支持携带附件',
        ...(revertAction ? { secondaryAction: revertAction } : {}),
      }
    }
    if (mode === 'send') {
      return {
        id: `cross-runtime-send:${targetInstanceId}:${targetModelId}`,
        tone: 'warning',
        title: confirmHint ? `请确认切换至 ${targetRuntimeLabel} 接力发送` : `切换至 ${targetRuntimeLabel} 接力发送`,
        tooltip: `将从 ${sourceRuntimeLabel} 切到 ${targetRuntimeLabel}，在同一工作区带入近期上下文新建原生会话（原会话缓存不共享）`,
        action: {
          label: input.handoffPending ? '正在接力…' : '接力并发送',
          loading: input.handoffPending,
          onClick: () => input.onCrossRuntimeHandoff('send'),
        },
        ...(revertAction ? { secondaryAction: revertAction } : {}),
      }
    }
    if (mode === 'continue') {
      return {
        id: `cross-runtime-continue:${targetInstanceId}:${targetModelId}`,
        tone: 'warning',
        title: confirmHint ? `请确认切换至 ${targetRuntimeLabel} 接力继续` : `切换至 ${targetRuntimeLabel} 接力继续`,
        tooltip: `将从 ${sourceRuntimeLabel} 切到 ${targetRuntimeLabel}，在同一工作区带入近期上下文从中断处继续`,
        action: {
          label: input.handoffPending ? '正在接力…' : '接力并继续',
          loading: input.handoffPending,
          onClick: () => input.onCrossRuntimeHandoff('continue'),
        },
        ...(revertAction ? { secondaryAction: revertAction } : {}),
      }
    }
    return {
      id: `cross-runtime-ready:${targetInstanceId}:${targetModelId}`,
      tone: 'neutral',
      title: `已选 ${targetRuntimeLabel} · 发送时将通过上下文接力切换`,
      tooltip: `原会话属于 ${sourceRuntimeLabel}，输入内容后可一键带入近期上下文交接给 ${targetRuntimeLabel}`,
      ...(revertAction ? { secondaryAction: revertAction } : {}),
    }
  }

  if (input.sideChatFailure) {
    const { sideChatFailure } = input
    return {
      id: `side-chat:${sideChatFailure.commandId ?? sideChatFailure.reason}`,
      tone: sideChatFailure.uncertain ? 'warning' : 'error',
      title: sideChatFailure.uncertain ? '侧聊结果待核对' : '无法开启侧聊',
      diagnostic: sideChatFailure.reason,
      ...(sideChatFailure.uncertain ? {
        action: {
          label: input.sideChatPending ? '正在查询…' : '查询回执',
          loading: input.sideChatPending,
          onClick: input.onCheckSideChat,
        },
      } : {
        onDismiss: input.onClearSideChatFailure,
      }),
    }
  }

  if (input.sideInputFailure?.owner === input.panelKey) {
    return {
      id: `side-input:${input.sideInputFailure.reason}`,
      tone: 'error',
      title: '无法从当前草稿开启侧聊',
      diagnostic: input.sideInputFailure.reason,
      onDismiss: input.onDismissSideInputFailure,
    }
  }

  if (input.currentCleanup) {
    const cleanup = input.currentCleanup
    return {
      id: `side-cleanup:${cleanup.commandId}`,
      tone: 'warning',
      title: '侧聊清理结果待核对',
      diagnostic: cleanup.reason,
      action: {
        label: '查询回执',
        onClick: () => input.onCheckSideCleanup(cleanup.threadId, cleanup.commandId),
      },
    }
  }

  const rollbackUnrestored = input.projection?.thread.rollbackUnrestored
  if (
    rollbackUnrestored
    && rollbackUnrestored.repositories.length > 0
    && input.dismissedRollbackUnrestoredId !== rollbackUnrestored.requestId
  ) {
    return {
      id: `rollback-unrestored:${rollbackUnrestored.requestId}`,
      tone: 'warning',
      title: '部分工作区文件未能还原',
      description: `以下目录在目标回合缺少可用快照，仅回退了对话记录：${rollbackUnrestored.repositories.join('、')}`,
      onDismiss: () => input.onDismissRollbackUnrestored(rollbackUnrestored.requestId),
    }
  }

  if (input.usageLimitRecovery) {
    return {
      id: `usage-limit:${input.usageLimitRecovery.runId}:${input.usageLimitRecovery.attempt}`,
      tone: 'warning',
      title: input.usageLimitRemainingSeconds !== null && input.usageLimitRemainingSeconds > 0
        ? `${input.runModel} 已限流 · ${input.usageLimitRemainingSeconds} 秒后重试`
        : `${input.runModel} 已限流`,
      action: {
        label: input.usageLimitActionPending ? '处理中…' : '立即重试',
        loading: input.usageLimitActionPending,
        disabled: !input.writable,
        onClick: input.onRetryUsageLimitNow,
      },
      secondaryAction: {
        label: '取消',
        disabled: !input.writable || input.usageLimitActionPending,
        onClick: input.onCancelUsageLimit,
      },
    }
  }

  if (input.latestRun && input.failedRunIssue && input.dismissedFailedRunId !== input.latestRun.id) {
    const runId = input.latestRun.id
    const recovering = input.recoveringRunId === runId
    const actionLabel = recovering
      ? (input.failedRunIssue.actionKind === 'handoff' ? '正在接力…' : '正在重试…')
      : input.failedRunIssue.actionLabel
    return {
      id: `failed-run:${runId}`,
      tone: input.failedRunIssue.tone ?? (input.failedRunIssue.uncertain ? 'warning' : 'error'),
      title: input.failedRunIssue.title,
      ...(input.failedRunIssue.description ? { description: input.failedRunIssue.description } : {}),
      diagnostic: input.failedRunIssue.reason,
      ...(input.failedRunIssue.actionKind !== 'none' && actionLabel ? {
        action: {
          label: actionLabel,
          loading: recovering,
          onClick: () => input.onFailedRunAction(runId),
        },
      } : {}),
      ...(!input.failedRunIssue.uncertain ? {
        onDismiss: () => {
          if (!recovering) input.onDismissFailedRun(runId)
        },
      } : {}),
    }
  }

  if (input.activeBackgroundManageError) {
    return {
      id: `thread-manage:${input.pendingChange?.command.commandId ?? input.managementError}`,
      tone: input.pendingChange || input.cleanupPending ? 'warning' : 'error',
      title: input.cleanupPending ? '会话已移除，后台正在清理' : input.pendingChange ? '会话操作待核对' : '会话操作未能完成',
      diagnostic: input.managementError,
      ...(input.pendingChange?.command.type === 'thread.delete'
        ? { action: { label: '刷新列表', onClick: input.onRefreshThreadList } }
        : input.pendingChange && input.writable
          ? { action: { label: '重试', onClick: input.onRetryThreadChange } }
          : {}),
      onDismiss: input.onClearPendingChange,
    }
  }

  if (input.activeSidebarListError && input.hasSidebarItems) {
    const daemonOutdated = isDaemonOutdatedError(input.listError)
    return {
      id: `thread-list:${daemonOutdated ? 'outdated' : input.listError}`,
      tone: 'error',
      title: '未能刷新会话列表',
      diagnostic: input.listError,
      ...(daemonOutdated ? {
        secondaryAction: {
          label: '运行状态',
          onClick: input.onOpenMachines,
        },
      } : {}),
      action: {
        label: '重试',
        onClick: input.onRetryList,
      },
      onDismiss: input.onDismissListError,
    }
  }

  if (!input.hasTarget && input.acpSelection) {
    return {
      id: `acp-permissions:${input.selectedModel?.instanceId}`,
      tone: 'neutral',
      title: '工具权限由本机引擎控制，部分文件修改或命令可能直接执行。',
    }
  }

  return null
}
