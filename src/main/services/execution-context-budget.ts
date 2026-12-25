export type RuntimeContextResource = { uri: string; mimeType?: string; text: string }
/** Fixed packets remain strict JSON text inside the supported native attachment. */
export const FIXED_EXECUTION_CONTEXT_MIME = 'text/plain' as const
const inputPrefixes = ['crux://execution-input/', 'trellis://execution-input/'] as const

export function executionInputUri(executionId: string, nodeId: string, digest: string, legacy = false): string {
  return `${inputPrefixes[legacy ? 1 : 0]}${executionId}/${encodeURIComponent(nodeId)}/${digest}`
}

export function isExecutionInputUri(uri: string): boolean {
  return inputPrefixes.some(prefix => uri.startsWith(prefix))
}
/** Literal SDK attachment framing, shared with the actual Pi engine. */
export function runtimeContextText(context?: readonly RuntimeContextResource[]): string {
  return context?.map(item => `\n\n<attached_context uri=${JSON.stringify(item.uri)} mimeType=${JSON.stringify(item.mimeType ?? 'text/plain')}>\n${item.text}\n</attached_context>`).join('') ?? ''
}
/** Implicit resource envelopes only; user text, images and unrelated context have separate bounds. */
export function executionContextEnvelopeBytes(resource: RuntimeContextResource): { acp: number; pi: number } {
  return { acp: Buffer.byteLength(JSON.stringify({ context: [resource] }), 'utf8'),
    pi: Math.max(Buffer.byteLength(JSON.stringify({ text: '', context: [resource] }), 'utf8'), Buffer.byteLength(runtimeContextText([resource]), 'utf8')) }
}
