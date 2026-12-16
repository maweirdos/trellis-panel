import { useEffect, useMemo, useRef, useState } from 'react'
import type { AcpAgentStatus } from '../../../../shared/types'
import {
  ensureRuntimeInventoryLoaded,
  getRuntimeInventorySnapshot,
  subscribeRuntimeInventory
} from '../../acp/useRuntimeInventoryRefresh'
import { useCollaborationPlatform } from '../../crux/collaboration-platform-store'
import { useTaskExecutions } from '../../crux/execution/useTaskExecutions'
import { statusOf, useCrux } from '../../crux/store'
import { useApp } from '../../store'
import { preloadPage } from '../layout/page-registry'
import type { GuideMilestoneStep } from './types'

export interface GuideMilestonesState {
  available: boolean
  steps: GuideMilestoneStep[]
  completedCount: number
  totalCount: number
  earnedXp: number
  totalXp: number
}

function ensureCruxPage(): void {
  preloadPage('crux')
  const app = useApp.getState()
  if (app.page !== 'crux') {
    app.setPage('crux')
  }
}

/**
 * 实时数据驱动的「起步里程碑」Hook：
 * 完整复用原 GetStartedWidget 的 5 项真实状态检测逻辑（运行环境、Agent、目录/仓库、委派任务、验收完成），
 * 仅由懒加载的 GuideCenterModal 直接引入，避免把 crux 运行时依赖拉入渲染层启动闭包。
 */
export function useGuideMilestones(onAfterAction?: () => void): GuideMilestonesState {
  const snapshot = useCrux((state) => state.snapshot)
  const currentSpaceId = useCrux((state) => state.currentSpaceId)
  const workspaceState = useCrux((state) => state.workspaceContext.state)
  const bootstrap = useCrux((state) => state.bootstrap)
  const setModule = useCrux((state) => state.setModule)
  const beginCreateTask = useCrux((state) => state.beginCreateTask)
  const openTask = useCrux((state) => state.openTask)
  const appProjectRoot = useApp((state) => state.snapshot?.meta.root)
  const customRuntimes = useCollaborationPlatform((state) => state.customRuntimes)
  const sessions = useTaskExecutions((state) => state.sessions)
  const ensureSubscribed = useTaskExecutions((state) => state.ensureSubscribed)
  const [detected, setDetected] = useState<AcpAgentStatus[]>(getRuntimeInventorySnapshot)

  const onAfterActionRef = useRef(onAfterAction)
  onAfterActionRef.current = onAfterAction

  useEffect(() => ensureSubscribed(), [ensureSubscribed])

  useEffect(() => {
    const unsubscribe = subscribeRuntimeInventory(setDetected)
    void ensureRuntimeInventoryLoaded()
    return unsubscribe
  }, [])

  useEffect(() => {
    if (!snapshot && workspaceState !== 'access-revoked') {
      void bootstrap()
    }
  }, [bootstrap, snapshot, workspaceState])

  return useMemo<GuideMilestonesState>(() => {
    if (!snapshot) {
      return {
        available: false,
        steps: [],
        completedCount: 0,
        totalCount: 0,
        earnedXp: 0,
        totalXp: 0
      }
    }

    const hasMachine =
      detected.some((item) => item.available && !item.setupRequired) ||
      customRuntimes.some((rt) => !rt.archived)
    const activeAgents = snapshot.agents.filter((agent) => !agent.archived && agent.enabled)
    const hasAgent = activeAgents.length > 0
    const hasWorkspace = Boolean(
      appProjectRoot ||
      activeAgents.some((agent) => agent.repositories.length > 0)
    )
    const delegatedTasks = snapshot.tasks.filter(
      (task) => task.executor?.kind === 'agent' || task.executor?.kind === 'crew'
    )
    const hasDelegated = delegatedTasks.length > 0 || sessions.length > 0
    const hasReviewedDone = snapshot.tasks.some((task) =>
      (task.executor?.kind === 'agent' || task.executor?.kind === 'crew') &&
      statusOf(snapshot, task.statusId)?.category === 'done'
    )

    const firstDelegatedTaskId = delegatedTasks[0]?.id ?? null

    const steps: GuideMilestoneStep[] = [
      {
        id: 'machine',
        title: '连接工作机器',
        cue: '配置至少 1 个本地 CLI 或自定义执行环境',
        points: 30,
        done: hasMachine,
        ctaLabel: '配置机器',
        runAction: () => {
          setModule('runtimes')
          ensureCruxPage()
          onAfterActionRef.current?.()
        }
      },
      {
        id: 'agent',
        title: '创建第一个 Agent',
        cue: '从模板或空白创建你的第一位 AI 队友',
        points: 30,
        done: hasAgent,
        ctaLabel: '去创建',
        runAction: () => {
          setModule('all-agents')
          ensureCruxPage()
          onAfterActionRef.current?.()
        }
      },
      {
        id: 'workspace',
        title: '关联工作目录或仓库',
        cue: '为空间或 Agent 绑定本机目录或 Git 仓库',
        points: 25,
        done: hasWorkspace,
        ctaLabel: '去关联',
        runAction: () => {
          setModule('all-agents')
          ensureCruxPage()
          onAfterActionRef.current?.()
        }
      },
      {
        id: 'delegate',
        title: '指派第一个任务',
        cue: '新建一条任务并将处理人指派给 Agent',
        points: 30,
        done: hasDelegated,
        ctaLabel: '新建并委派',
        runAction: () => {
          ensureCruxPage()
          beginCreateTask(currentSpaceId ? { spaceId: currentSpaceId } : undefined)
          onAfterActionRef.current?.()
        }
      },
      {
        id: 'review',
        title: '验收并完成任务',
        cue: '检查 Agent 工作结果并将任务改为已完成',
        points: 35,
        done: hasReviewedDone,
        ctaLabel: firstDelegatedTaskId ? '查看任务' : '打开任务',
        runAction: () => {
          ensureCruxPage()
          if (firstDelegatedTaskId) {
            openTask(firstDelegatedTaskId)
          } else {
            setModule('tasks')
          }
          onAfterActionRef.current?.()
        }
      }
    ]

    let completedCount = 0
    let earnedXp = 0
    let totalXp = 0
    for (const step of steps) {
      totalXp += step.points
      if (step.done) {
        completedCount += 1
        earnedXp += step.points
      }
    }

    return {
      available: true,
      steps,
      completedCount,
      totalCount: steps.length,
      earnedXp,
      totalXp
    }
  }, [
    snapshot,
    detected,
    customRuntimes,
    appProjectRoot,
    sessions,
    currentSpaceId,
    setModule,
    beginCreateTask,
    openTask
  ])
}
