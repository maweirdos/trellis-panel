import type { AssistantCitation } from './assistantCitations'

export const ASSISTANT_CITATION_MAX_TEXT_LENGTH = 8_000
export const ASSISTANT_CITATION_MAX_COMMENT_LENGTH = 8_000
export const ASSISTANT_CITATION_CONTEXT_LENGTH = 32
// Provider message IDs can contain nested, re-encoded thread and turn IDs.
export const ASSISTANT_CITATION_MAX_ID_LENGTH = 4_096

type CitationFields = Omit<AssistantCitation, 'environmentId' | 'threadId' | 'messageId'> & {
  environmentId: string
  threadId: string
  messageId: string
}

/** Both the wire schema and the editor link parser supply typed fields with trimmed IDs. */
export function validCitationFields(value: CitationFields): value is AssistantCitation {
  return [value.environmentId, value.threadId, value.messageId].every(id =>
    id.length > 0 && id.length <= ASSISTANT_CITATION_MAX_ID_LENGTH && id === id.trim(),
  ) && value.text.length <= ASSISTANT_CITATION_MAX_TEXT_LENGTH && value.text.trim().length > 0
    && (value.comment?.length ?? 0) <= ASSISTANT_CITATION_MAX_COMMENT_LENGTH
    && value.prefix.length <= ASSISTANT_CITATION_CONTEXT_LENGTH
    && value.suffix.length <= ASSISTANT_CITATION_CONTEXT_LENGTH
    && Number.isSafeInteger(value.start) && value.start >= 0
    && Number.isSafeInteger(value.end) && value.end > value.start
}
