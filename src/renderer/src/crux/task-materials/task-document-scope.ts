import { createContext, useCallback, useEffect, useRef, useState } from 'react'
import { effectiveTaskDescription, type CruxTask } from '@shared/crux'
import type { TaskInputRead } from '@shared/team-task-inputs'
import type { TeamTaskMaterialView } from '@shared/team-task-materials'
import type { TaskMaterialEntryRequest, TaskMaterialReviewState } from './TaskMaterials'

export type AdoptionRequest = { document: TeamTaskMaterialView; inputs: TaskInputRead }

/** The post and the workflow use one editor, with the original task's draft lease. */
export function useTaskDocuments(inputs: TaskInputRead | null, owns: () => boolean, task: CruxTask) {
  const [open, setOpen] = useState(false)
  const [inputsOpen, setInputsOpen] = useState<boolean>()
  const [entry, setEntry] = useState<TaskMaterialEntryRequest>()
  const [review, setReview] = useState<TaskMaterialReviewState>({ state: 'loading', document: null, refreshing: true, incomplete: false })
  const [request, setRequest] = useState<AdoptionRequest | null>(null)
  const editorButton = useRef<HTMLButtonElement>(null)
  const inputsButton = useRef<HTMLButtonElement>(null)
  const current = useRef(owns)
  current.current = owns
  const preview = inputs?.adoption
  const verified = inputs && preview && inputs.taskId === task.id && inputs.taskCreatedAt === task.createdAt &&
    inputs.spaceId === task.spaceId && preview.fence.taskUpdatedAt === task.updatedAt &&
    preview.fence.sourceDigest === preview.brief.sourceDigest && preview.brief.description === effectiveTaskDescription(task)
  useEffect(() => {
    if (!verified || !preview.canAdopt || inputs.current || task.completedAt ||
      ['testing', 'acceptance', 'needs_info', 'done'].includes(preview.fence.stage ?? '')) return
    setInputsOpen(open => open ?? true)
  }, [verified, inputs, preview, task.completedAt])
  const confirmed = verified ? task.clarifications?.filter(note => !note.withdrawn && note.body.trim() &&
    preview.brief.clarifications?.some(item => item.commentId === note.commentId &&
      item.confirmedAt === note.confirmedAt && item.confirmedBy === note.confirmedBy)) ?? [] : []
  const showEditor = useCallback((target?: Omit<TaskMaterialEntryRequest, 'requestId'>) => {
    if (!current.current()) return
    if (target) setEntry(previous => ({ ...target, requestId: (previous?.requestId ?? 0) + 1 }))
    setOpen(true)
    editorButton.current?.focus()
  }, [])
  const showInputs = useCallback((selection?: AdoptionRequest) => {
    if (!current.current()) return
    setRequest(selection ?? null)
    setInputsOpen(true)
    inputsButton.current?.focus()
  }, [])
  return { inputs, confirmed, open, setOpen, inputsOpen: inputsOpen ?? false, setInputsOpen, entry, setEntry, editorButton, inputsButton, review, setReview,
    request, setRequest, showEditor, showInputs }
}

export const TaskDocumentScope = createContext<ReturnType<typeof useTaskDocuments> | null>(null)
