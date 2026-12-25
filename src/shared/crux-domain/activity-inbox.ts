import { trimCruxInbox, type CruxID, type CruxInboxItem, type CruxSnapshot } from '@shared/crux'
import { nextId, nowIso } from './store'

export function pushActivity(draft: CruxSnapshot, taskId: CruxID, kind: string, text: string, at?: string): void {
  draft.activities.unshift({ id: nextId('ac'), taskId, kind, text, at: at ?? nowIso() })
}

type InboxStateKey = 'id' | 'at' | 'read' | 'cleared' | 'snoozedUntil'
type NewInboxItem = Omit<CruxInboxItem, InboxStateKey> & Partial<Record<InboxStateKey, never>> & { recipientIds: CruxID[] }

export function pushInbox(draft: CruxSnapshot, { recipientIds, ...content }: NewInboxItem, at?: string): void {
  const id = nextId('in')
  // 快照直接序列化对象。自行取时的提醒和复用事务时间的提醒各自保留原有键序。
  const item = at === undefined
    ? { id, read: false, at: nowIso(), ...content, recipientIds }
    : { id, ...content, at, read: false, recipientIds }
  draft.inbox.unshift(item)
  draft.inbox = trimCruxInbox(draft.inbox)
}
