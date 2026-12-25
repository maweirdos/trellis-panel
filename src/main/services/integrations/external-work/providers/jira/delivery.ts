import { createHash } from 'node:crypto'
import { recordOf, rowsOf, textOf } from '@main/services/integrations/transport'
import type { DeliveryHistory } from '@shared/external-work/delivery'
import { mapJiraStatusCategory } from './normalize'

/** Only surface the evidence needed for reconciliation, never the full changelog or raw comment bodies. */
export function jiraDeliveryHistory(issue: unknown, comments: unknown): DeliveryHistory {
  const history = recordOf(recordOf(issue).changelog).histories
  const transitions = (Array.isArray(history) ? rowsOf(history) : []).flatMap(row => {
    const at = Date.parse(textOf(row.created))
    const id = textOf(row.id)
    if (!id || !Number.isFinite(at) || !Array.isArray(row.items)) return []
    return rowsOf(row.items).filter(item => item.field === 'status').map(item => {
      const to = textOf(item.toString)
      const previous = mapJiraStatusCategory('', textOf(item.fromString))
      const next = mapJiraStatusCategory('', to)
      const returned = (previous === 'review' || previous === 'done') && (next === 'todo' || next === 'in_progress')
      return { id, at, from: textOf(item.from), to, ...(returned && { returned: true as const }) }
    })
  }).slice(-100)
  const evidence = (Array.isArray(comments) ? rowsOf(comments) : []).slice(-100).flatMap(row => {
    const id = textOf(row.id)
    const at = Date.parse(textOf(row.created))
    if (!id || !Number.isFinite(at) || typeof row.body !== 'string') return []
    const digest = createHash('sha256').update(row.body.trim().replace(/\r\n?/g, '\n')).digest('hex')
    return [{ id, at, digest }]
  })
  return { transitions, comments: evidence }
}
