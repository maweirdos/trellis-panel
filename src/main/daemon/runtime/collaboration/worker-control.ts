import type { ConversationRuntimeRequest, ConversationThreadCommand } from '../../../../shared/conversation/command-runtime'
import { DaemonError } from '../../../platform/errors'
import { commandPayloadDigest } from '../../../services/conversation/persistence/event-store'

export function collaborationQuestion(request: ConversationRuntimeRequest): { id: string; text: string } | undefined {
  const { requestId, generation, payload } = request
  if (request.kind !== 'user-input' || payload.kind !== 'user-input' || payload.responseMode === 'message' ||
    payload.questions.length !== 1 || !requestId || !Number.isSafeInteger(generation) || generation < 1) return
  const question = payload.questions[0]
  if (!question?.id?.trim() || question.id.length > 200 || question.id === '__proto__' || !question.prompt?.trim() ||
    question.choices?.length || question.acceptsTextAttachments || question.allowCustom === false) return
  return { id: commandPayloadDigest({ requestId, generation, payload }), text: question.prompt }
}

export function collaborationFollowUp(
  input: { commandId: string; threadId: string; text: string; instanceId: string; model: string },
  request?: ConversationRuntimeRequest,
  questionId?: string,
): Extract<ConversationThreadCommand, { type: 'message.dispatch' | 'runtime-request.respond' }> {
  const { commandId, threadId, text } = input
  if (!request) {
    if (questionId !== undefined) throw new DaemonError('E_CONFLICT', '原提问已结束，未将答复作为补充指令发送。')
    return {
      ...input, type: 'message.dispatch', deliveryIntent: 'steer',
      messageId: commandPayloadDigest(['collaboration-steer', threadId, commandId]),
    }
  }
  const question = collaborationQuestion(request)
  if (!question || request.payload.kind !== 'user-input') {
    throw new DaemonError('E_DENIED', '补充指令只能回答单个实时文本问题，不能代替审批、选择或多项回答。')
  }
  if (question.id !== questionId) throw new DaemonError('E_CONFLICT', '模型有新提问，请先核对问题再答复。')
  if (text.length > 4000) throw new DaemonError('E_INVALID_ARG', '问题答复不能超过 4000 字。')
  return {
    type: 'runtime-request.respond', commandId, threadId, requestId: request.requestId,
    generation: request.generation, answers: { [request.payload.questions[0].id]: text },
  }
}
