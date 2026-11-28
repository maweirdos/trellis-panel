import type { JSX } from 'react'
import { ArrowUpRight, Layers, MessageSquareWarning, Sparkles, X } from 'lucide-react'
import type { OpenArtifactIntentSuggestion, OpenArtifactPushEvent } from '../../../shared/open-artifact'
import { Button } from '../my/ui'
import '../open-artifact/open-artifact.css'

export function ArtifactIntentBanner({
  suggestion,
  busy = false,
  onAccept,
  onDismiss,
  onOpenExisting
}: {
  readonly suggestion: OpenArtifactIntentSuggestion
  readonly busy?: boolean
  readonly onAccept: () => void
  readonly onDismiss: () => void
  readonly onOpenExisting?: (item: OpenArtifactIntentSuggestion['existingArtifacts'][number]) => void
}): JSX.Element {
  return (
    <div className="oa-intent-banner" role="region" aria-label="Artifacts 意图建议">
      <div className="oa-intent-row">
        <div className="oa-intent-copy">
          <div className="oa-intent-title-line">
            <Sparkles size={14} className="text-my-secondary shrink-0" aria-hidden="true" />
            <span className="my-item-title">{suggestion.title}</span>
            <span className="my-chip">{suggestion.typeLabel}</span>
          </div>
          <span className="my-item-description">{suggestion.reason}</span>
        </div>
        <div className="oa-intent-actions">
          <Button type="button" size="sm" variant="primary" disabled={busy} onClick={onAccept}>
            {busy ? '正在启用…' : '启用 Artifacts 生成'}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onDismiss}>
            继续普通对话
          </Button>
        </div>
      </div>
      {suggestion.existingArtifacts.length > 0 && onOpenExisting && (
        <div className="oa-intent-related">
          <span className="my-item-description">已有相似产物：</span>
          {suggestion.existingArtifacts.map((item) => (
            <button
              key={item.id}
              type="button"
              className="my-chip"
              onClick={() => onOpenExisting(item)}
            >
              <Layers size={12} aria-hidden="true" />
              <span>{item.title}</span>
              <ArrowUpRight size={12} aria-hidden="true" />
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function ArtifactWakeBanner({
  wake,
  onApplyToDraft,
  onDismiss
}: {
  readonly wake: Extract<OpenArtifactPushEvent, { kind: 'wake' }>
  readonly onApplyToDraft: () => void
  readonly onDismiss: () => void
}): JSX.Element {
  const isCollaborator = wake.requiresApproval
  return (
    <div className="oa-intent-banner" role="region" aria-label="产物批注通知">
      <div className="oa-intent-row">
        <div className="oa-intent-copy">
          <div className="oa-intent-title-line">
            {isCollaborator
              ? <MessageSquareWarning size={14} className="text-my-warning shrink-0" aria-hidden="true" />
              : <Layers size={14} className="text-my-secondary shrink-0" aria-hidden="true" />}
            <span className="my-item-title">
              {isCollaborator ? `协作者审阅批注 · ${wake.title}` : `来自产物画布的修改请求 · ${wake.title}`}
            </span>
          </div>
          <span className="my-item-description">
            {isCollaborator
              ? `${wake.summary}（外部协作者意见不自动触发执行，请人工审阅后决定是否带入对话）`
              : (wake.userText || wake.summary)}
          </span>
        </div>
        <div className="oa-intent-actions">
          <Button type="button" size="sm" variant={isCollaborator ? 'outline' : 'primary'} onClick={onApplyToDraft}>
            带入输入框修改
          </Button>
          <button type="button" className="my-icon-control" aria-label="忽略此批注提示" onClick={onDismiss}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  )
}
