import { useState, type JSX } from 'react'
import { Modal } from '../ui'
import { GitWorkbench, type GitWorkbenchTab } from './GitWorkbench'
import type { GitRepoChoice } from './types'

export interface CommitHistoryModalProps {
  open: boolean
  root: string | null
  initialTab?: GitWorkbenchTab
  repoChoices?: readonly GitRepoChoice[]
  pickingRepo?: boolean
  pickError?: string | null
  knownTaskIds?: ReadonlySet<string>
  onPickRepo?: () => void
  onOpenTask?: (taskId: string) => void
  onClose: () => void
  onOpenWorkspace?: () => void
}

/**
 * In-place Git modal with unified Commit History topology & Workspace Changes workbench.
 * Never short-circuits above <Modal> so usePresence exit motion completes cleanly.
 */
export function CommitHistoryModal({
  open,
  root,
  initialTab = 'history',
  repoChoices,
  pickingRepo,
  pickError,
  knownTaskIds,
  onPickRepo,
  onOpenTask,
  onClose
}: CommitHistoryModalProps): JSX.Element {
  const [selectedOverride, setSelectedOverride] = useState<string | null>(null)
  const effectiveRoot = selectedOverride ?? root

  return (
    <Modal
      open={open}
      placement="center"
      width={940}
      onClose={() => {
        setSelectedOverride(null)
        onClose()
      }}
      ariaLabel="Git 提交历史与工作区"
    >
      {(effectiveRoot || onPickRepo) && (
        <div className="my-git-history-modal-shell">
          <GitWorkbench
            key={`${effectiveRoot ?? 'empty'}:${initialTab}`}
            root={effectiveRoot}
            mode="modal"
            frameless
            initialTab={initialTab}
            repoChoices={repoChoices}
            pickingRepo={pickingRepo}
            pickError={pickError}
            knownTaskIds={knownTaskIds}
            onSelectRepo={setSelectedOverride}
            onPickRepo={onPickRepo}
            onOpenTask={(taskId) => {
              onClose()
              onOpenTask?.(taskId)
            }}
            onClose={() => {
              setSelectedOverride(null)
              onClose()
            }}
          />
        </div>
      )}
    </Modal>
  )
}
