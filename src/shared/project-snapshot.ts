import { z } from 'zod'
import type { ProjectSnapshot, TaskInfo } from './types'

export const MAX_SNAPSHOT_CHANGES = 32

export const projectSnapshotCursorSchema = z.object({
  projectRoot: z.string().min(1).max(32768),
  projectGeneration: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  documentsRevision: z.number().int().nonnegative()
}).strict()

export type ProjectSnapshotCursor = z.infer<typeof projectSnapshotCursorSchema>
export type ProjectSnapshotSync = 'read' | 'detach' | ProjectSnapshotCursor
export type ProjectSnapshotDelta = ProjectSnapshotCursor & {
  baseRevision: number
  scannedAt: number
  changes: { index: number; task: TaskInfo }[]
}

export function snapshotCursor(snapshot: ProjectSnapshot): ProjectSnapshotCursor | null {
  const parsed = projectSnapshotCursorSchema.safeParse({
    projectRoot: snapshot.meta.root,
    projectGeneration: snapshot.projectGeneration,
    revision: snapshot.revision,
    documentsRevision: snapshot.documentsRevision
  })
  return parsed.success ? parsed.data : null
}
