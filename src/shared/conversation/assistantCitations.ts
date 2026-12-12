import * as Schema from "effect/Schema";
import { EnvironmentId, MessageId, ThreadId } from "./baseSchemas.ts";
import { validCitationFields } from "./assistantCitationFields.ts";
export * from "./assistantCitationFields.ts";

/** Positions are UTF-16 offsets, not Markdown offsets. */
export const AssistantCitation = Schema.Struct({
  version: Schema.Literal(1),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
  text: Schema.String,
  comment: Schema.optional(Schema.String),
  start: Schema.Number,
  end: Schema.Number,
  prefix: Schema.String,
  suffix: Schema.String,
}).check(Schema.makeFilter((citation) => validCitationFields(citation)));
export type AssistantCitation = typeof AssistantCitation.Type;
