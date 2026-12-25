export class ConversationTurnOutcomeUnknownError extends Error {
  constructor(readonly turnId: string, options?: ErrorOptions) {
    super(turnId ? `The provider did not confirm the outcome of turn ${turnId}.` : 'The provider did not confirm receipt of the turn.', options)
    this.name = 'ConversationTurnOutcomeUnknownError'
  }
}

export class ConversationTurnRejectedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ConversationTurnRejectedError'
  }
}
