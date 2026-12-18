import { conversationConfigureSchema, conversationRecoverModelSchema } from './acp-configuration'
import { privateNativeOwnerSchema } from './private-conversations'

export const privateNativeConfigureSchema = privateNativeOwnerSchema.extend({ input: conversationConfigureSchema }).strict()
export const privateNativeRecoverModelSchema = privateNativeOwnerSchema.extend({ input: conversationRecoverModelSchema }).strict()
