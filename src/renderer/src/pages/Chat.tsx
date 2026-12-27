import { FolderOpen } from 'lucide-react'
import { useEffect, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { ThreadRouteView } from '@/conversation-workbench/ThreadRouteView'
import { useConversationNavigation } from '@/conversation-workbench/conversation-navigation-store'
import { rememberWorkRoot, savedWorkRoot } from '@/conversation-workbench/conversation-storage'
import { useAgentChatBridge } from '@/crux/agent-chat-bridge'
import { StartupContentCommit } from '@/daemon/StartupContext'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { GUIDE_ANCHORS, guideAnchorProps } from '@/my/guides/anchors'
import { useMy } from '@/my/store'
import { Button, EmptyState } from '@/my/ui'
import { useApp } from '@/store'
import { LazyStage } from '@workspace/controls/PageLoading'
import type { EmbeddedCruxChatConfig } from '@workspace/workspace-host'

let retainedWorkRoot = savedWorkRoot()
let workRootInflight: Promise<string | undefined> | undefined

export function preloadWorkConversationRoot(): Promise<string | undefined> {
  if (!hasIpc) return Promise.resolve(undefined)
  if (workRootInflight) return workRootInflight
  const pending = api.conversationWorkRoot().then(result => {
    if (result.ok && result.root) {
      retainedWorkRoot = result.root
      rememberWorkRoot(result.root)
      return result.root
    }
    return undefined
  }).catch(() => undefined).finally(() => {
    if (workRootInflight === pending) workRootInflight = undefined
  })
  workRootInflight = pending
  return pending
}

function WorkConversation({ active, embeddedCrux }: { active: boolean; embeddedCrux?: EmbeddedCruxChatConfig }): JSX.Element {
  const [root, setRoot] = useState<string | undefined>(() => retainedWorkRoot)
  const [issue, setIssue] = useState('')
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    if (!active || !hasIpc) return
    let current = true
    void api.conversationWorkRoot().then(result => {
      if (!current) return
      if (result.ok) {
        retainedWorkRoot = result.root
        rememberWorkRoot(result.root)
        setRoot(prev => prev === result.root ? prev : result.root)
        setIssue('')
      } else {
        retainedWorkRoot = undefined
        rememberWorkRoot()
        setRoot(undefined)
        setIssue(result.error)
      }
    }).catch(() => { if (current && !retainedWorkRoot) setIssue('无法打开 Work 会话目录。') })
    return () => { current = false }
  }, [active, retry])

  const waitingRoot = !root && hasIpc && !issue
  return (
    <LazyStage variant="page" loading={waitingRoot} showFallback={active} animateOnlyAfterLoad>
      {root ? (
        <><ThreadRouteView root={root} source="work" embeddedCrux={embeddedCrux} /><StartupContentCommit active={active} /></>
      ) : !hasIpc ? (
        <><EmptyState title="请在 crux 桌面端打开对话" /><StartupContentCommit active={active} /></>
      ) : issue ? (
        <><section className="flex h-full min-h-0 flex-col items-center justify-center p-6">
          <div className="w-full max-w-2xl">
            <FeedbackNotice variant="bar" title="无法打开 Work 对话" description={issue}
              actions={<Button size="sm" variant="outline" onClick={() => setRetry(value => value + 1)}>重新打开</Button>} />
          </div>
        </section><StartupContentCommit active={active} /></>
      ) : null}
    </LazyStage>
  )
}

function CodeProjectPrompt(): JSX.Element {
  const canOpen = useMy((state) => state.canOpenLocalProject)
  const pickAndOpen = useApp((state) => state.pickAndOpen)
  const openError = useApp((state) => state.openError)
  const [opening, setOpening] = useState(false)
  const [issue, setIssue] = useState('')

  async function chooseProject(): Promise<void> {
    setOpening(true)
    setIssue('')
    try {
      await pickAndOpen({ keepPage: true })
    } catch (error) {
      setIssue(error instanceof Error ? error.message : String(error))
    } finally {
      setOpening(false)
    }
  }

  return <section className="flex h-full min-h-0 flex-col items-center justify-center gap-3 overflow-auto p-4" aria-label="对话工作目录">
    <EmptyState title="选择对话使用的本机目录" />
    <div className="flex flex-wrap items-center justify-center gap-2" {...guideAnchorProps(GUIDE_ANCHORS.chatWorkdir)}>
      <Button size="sm" variant="outline" onClick={() => void chooseProject()} disabled={!canOpen || opening} aria-busy={opening}>
        <FolderOpen size={15} aria-hidden="true" />打开本机工程…
      </Button>
      <Button size="sm" variant="ghost" onClick={() => useMy.getState().setChatWorkdirMode('default')}>
        使用托管默认目录
      </Button>
    </div>
    {(issue || openError) && <div className="w-full max-w-xl">
      <FeedbackNotice variant="bar" title="工程打开失败" description={issue || openError || undefined} />
    </div>}
  </section>
}

export function ChatPage({ active, embeddedCrux }: { active: boolean; embeddedCrux?: EmbeddedCruxChatConfig }): JSX.Element {
  const privateMode = useMy(state => state.chatWorkdirMode)
  const agentMode = useAgentChatBridge(state => state.workdirMode)
  const agentDirectoryPath = useAgentChatBridge(state => state.directoryPath)
  const directoryMode = (embeddedCrux ? agentMode : privateMode) === 'directory'
  const appRoot = useApp((state) => state.snapshot?.meta.root)
  const activeCodeTarget = useConversationNavigation((state) => state.activeCodeTarget)
  if (embeddedCrux?.lockedThread) {
    const locked = embeddedCrux.lockedThread
    return <LazyStage variant="page" showFallback={active} animateOnlyAfterLoad>
      <ThreadRouteView
        root={locked.root}
        source="code"
        target={{ key: `locked:${locked.threadId}`, threadId: locked.threadId }}
        embeddedCrux={embeddedCrux}
      />
      <StartupContentCommit active={active} />
    </LazyStage>
  }
  let content: JSX.Element
  if (activeCodeTarget && !embeddedCrux) {
    content = <>
      <ThreadRouteView
        root={activeCodeTarget.cwd}
        source={activeCodeTarget.source}
        target={{ key: `${activeCodeTarget.source}:${activeCodeTarget.cwd}`, threadId: activeCodeTarget.threadId }}
      />
      <StartupContentCommit active={active} />
    </>
  } else if (embeddedCrux) {
    // 空间 Agent 对话仅使用统一解析出的 Agent/空间绑定目录，绝不静默回退到无关的全局 appRoot。
    content = directoryMode && agentDirectoryPath
      ? <><ThreadRouteView root={agentDirectoryPath} source="code" embeddedCrux={embeddedCrux} /><StartupContentCommit active={active} /></>
      : <WorkConversation active={active} embeddedCrux={embeddedCrux} />
  } else if (!directoryMode) content = <WorkConversation active={active} embeddedCrux={embeddedCrux} />
  else if (!appRoot) content = <><CodeProjectPrompt /><StartupContentCommit active={active} /></>
  else content = <><ThreadRouteView root={appRoot} source="code" embeddedCrux={embeddedCrux} /><StartupContentCommit active={active} /></>
  return <LazyStage variant="page" showFallback={active} animateOnlyAfterLoad>
    {content}
  </LazyStage>
}
