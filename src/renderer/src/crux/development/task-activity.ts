import { createContext } from 'react'

/** The open task panel owns the live read. Its Jira launcher only mirrors the result. */
export interface TaskActivity {
  label: string
  kind: 'working' | 'attention' | 'review' | 'finished'
}

export type ReportTaskActivity = (value?: TaskActivity) => void
export const TaskActivityContext = createContext<ReportTaskActivity | undefined>(undefined)
