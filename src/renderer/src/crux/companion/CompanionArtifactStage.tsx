import { useMemo, type JSX } from 'react'
import { ArrowUpRight, Loader2, RefreshCw } from 'lucide-react'
import { api, hasIpc } from '../../api'
import { DesignWorkspace } from '../../designs/DesignWorkspace'
import type { DesignTurnTarget } from '../../designs/DesignTurnDialog'
import { openDesign } from '../../designs/navigation'
import { useCreationView } from '../../creations/hooks'
import { openCreation } from '../../creations/navigation'
import { PrototypePreview } from '../../creations/PrototypePreview'
import { MarkdownView } from '../../components/MarkdownView'
import { Button } from '../../my/ui'
import { useCrux } from '../store'
import type { CompanionArtifact } from '@workspace/collaboration/companion/types'

interface CompanionArtifactStageProps {
  artifact: CompanionArtifact
  onClose: () => void
  onReferenceToAgent?: (draftText: string, artifact: CompanionArtifact) => void
}

function formatDesignReferencePrompt(target: DesignTurnTarget): string {
  const header = `参考画布「${target.title}」`
  if (!target.selection) {
    return `${header}，请结合当前任务帮我审阅或继续调整这套设计：`
  }
  const snippet = target.selection.text?.trim().slice(0, 120)
  const label = snippet ? `元素 <${target.selection.tagName ?? 'node'}>（${snippet}）` : `元素 ${target.selection.selector}`
  return `${header} 中选中的 ${label}，请帮我修改：`
}

function TeamCreationPreview({
  artifact
}: {
  artifact: Extract<CompanionArtifact, { kind: 'creation' }>
}): JSX.Element {
  const context = useCrux((state) => state.workspaceContext)
  const { view, busy, error, refresh } = useCreationView(artifact.creationId, artifact.revisionId)

  const openStandalone = (): void => {
    if (!context.actorId) return
    openCreation({
      workspaceKey: context.key,
      actorId: context.actorId,
      creationId: artifact.creationId,
      revisionId: artifact.revisionId,
      scope: 'team',
      spaceId: artifact.spaceId
    })
  }

  if (!view && busy) {
    return (
      <div className="companion-stage-placeholder" role="status">
        <Loader2 size={18} className="animate-spin motion-reduce:animate-none text-my-icon-secondary" />
        <span className="text-my-xs text-my-tertiary">正在加载团队产物版本…</span>
      </div>
    )
  }

  if (!view) {
    return (
      <div className="companion-stage-placeholder" role="alert">
        <p className="text-my-sm text-my-secondary">{error?.error ?? '暂时无法读取该团队产物版本。'}</p>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => void refresh()}>
            <RefreshCw size={13} />重试
          </Button>
          <Button size="sm" variant="ghost" onClick={openStandalone}>
            <ArrowUpRight size={13} />在产物库打开
          </Button>
        </div>
      </div>
    )
  }

  if (view.summary.kind === 'prototype') {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <PrototypePreview body={view.selected.body} title={view.summary.title} mode="browse" onSelect={() => undefined} />
      </div>
    )
  }

  return (
    <div className="companion-creation-doc my-scrollbar min-h-0 flex-1 overflow-y-auto">
      <article className="my-chat-prose mx-auto max-w-[72ch] px-6 py-5">
        <MarkdownView content={view.selected.body || '暂无正文内容。'} />
      </article>
    </div>
  )
}

export function CompanionArtifactStage({
  artifact,
  onClose,
  onReferenceToAgent
}: CompanionArtifactStageProps): JSX.Element {
  const versionRequest = useMemo(() => (
    artifact.kind === 'design' && artifact.candidateId
      ? { version: `candidate:${artifact.candidateId}`, token: `${artifact.documentId}:${artifact.candidateId}` }
      : null
  ), [artifact])

  if (artifact.kind === 'design') {
    return (
      <div className="companion-design-host">
        <DesignWorkspace
          key={artifact.documentId}
          documentId={artifact.documentId}
          versionRequest={versionRequest}
          embedded
          onClose={onClose}
          onReference={onReferenceToAgent ? (target) => {
            onReferenceToAgent(formatDesignReferencePrompt(target), artifact)
          } : undefined}
        />
      </div>
    )
  }

  if (artifact.kind === 'custom') {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {artifact.render({
          onClose,
          onReferenceToAgent: (draftText) => onReferenceToAgent?.(draftText, artifact)
        })}
      </div>
    )
  }

  return <TeamCreationPreview key={`${artifact.creationId}:${artifact.revisionId ?? ''}`} artifact={artifact} />
}

export function openCompanionArtifactStandalone(
  artifact: CompanionArtifact,
  workspaceContext: { key: string; actorId?: string | null }
): void {
  if (artifact.kind === 'design') {
    openDesign(artifact.documentId, artifact.candidateId)
    return
  }
  if (artifact.kind === 'custom') {
    if (artifact.externalUrl && hasIpc) void api.openExternal(artifact.externalUrl)
    return
  }
  if (!workspaceContext.actorId) return
  openCreation({
    workspaceKey: workspaceContext.key,
    actorId: workspaceContext.actorId,
    creationId: artifact.creationId,
    revisionId: artifact.revisionId,
    scope: 'team',
    spaceId: artifact.spaceId
  })
}
