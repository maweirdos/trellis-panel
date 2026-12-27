import type { JSX } from 'react'
import { PageLoading } from '@/my/ui'
import { usePresence } from '@workspace/controls/presence'
import './prototype-preview.css'

// The frame must stay mounted to send its own ready signal.
export function PreviewLoading({ loading, label }: { loading: boolean; label: string }): JSX.Element | null {
  const presence = usePresence(loading)
  if (!presence.mounted) return null
  return (
    <div className="preview-loading" data-state={presence.state} aria-hidden={!loading || undefined}>
      <PageLoading label={label} />
    </div>
  )
}
