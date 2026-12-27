import { ArrowUpRight, RefreshCw } from 'lucide-react'
import { useMemo, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { MarkdownView } from '@/components/MarkdownView'
import { PrototypePreview } from '@/creations/PrototypePreview'
import { useCreationView } from '@/creations/hooks'
import { openCreation } from '@/creations/navigation'
import { useCrux } from '@/crux/store'
import type { DesignTurnTarget } from '@/designs/DesignTurnDialog'
import { DesignWorkspace } from '@/designs/DesignWorkspace'
import { openDesign } from '@/designs/navigation'
import { Button, LazyStage } from '@/my/ui'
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

  return (
    <LazyStage variant="subview" label="载入团队产物" loading={busy && !view} animateOnlyAfterLoad>
      {!view ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-4">
          <p role="alert" className="my-scrollbar max-h-40 max-w-full overflow-auto break-words text-my-sm text-my-secondary">
            {error?.error ?? '无法读取团队产物版本'}
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            <Button size="sm" variant="outline" onClick={() => void refresh()}>
              <RefreshCw size={13} />重试
            </Button>
            <Button size="sm" variant="ghost" disabled={!context.actorId} onClick={openStandalone}>
              <ArrowUpRight size={13} />在产物库打开
            </Button>
          </div>
        </div>
      ) : view.summary.kind === 'prototype' ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <PrototypePreview body={view.selected.body} title={view.summary.title} mode="browse" onSelect={() => undefined} />
        </div>
      ) : (
        <div className="companion-creation-doc my-scrollbar min-h-0 flex-1 overflow-y-auto">
          <article className="my-chat-prose mx-auto max-w-[72ch] px-6 py-5">
            <MarkdownView content={view.selected.body || '暂无正文'} />
          </article>
        </div>
      )}
    </LazyStage>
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
