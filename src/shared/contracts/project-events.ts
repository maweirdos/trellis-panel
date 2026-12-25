export type ProjectEventSource = 'project' | 'trellis'

export function isProjectEventSource(value: unknown): value is ProjectEventSource {
  return value === 'project' || value === 'trellis'
}
