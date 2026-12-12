import type { OpenArtifactMcpGrant } from '../../../shared/open-artifact'

export type OpenArtifactMcpToolName = 'Artifact' | 'ArtifactData' | 'ArtifactComments'

export interface OpenArtifactMcpCallResult {
  readonly success: boolean
  readonly text: string
}

/**
 * Loopback JSON-RPC 2.0 client for calling crux's allowlisted ArtifactMcpBridge
 * from host-mediated dynamic tools (such as Codex dynamicTools under networkAccess=false).
 */
export async function callArtifactMcpTool(
  grant: OpenArtifactMcpGrant,
  toolName: OpenArtifactMcpToolName,
  args: Record<string, unknown>
): Promise<OpenArtifactMcpCallResult> {
  const header = grant.headers[0]
  const response = await fetch(grant.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      [header.name]: header.value
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: args
      }
    }),
    signal: AbortSignal.timeout(55_000)
  })
  if (!response.ok) {
    return { success: false, text: `Open Artifact 工具桥接返回 HTTP ${response.status}` }
  }
  const body = await response.json() as {
    result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean }
    error?: { message?: string }
  }
  if (body.error) {
    return { success: false, text: body.error.message || 'Open Artifact 工具调用失败' }
  }
  const text = body.result?.content
    ?.filter((item) => item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text ?? '')
    .join('\n') || '{}'
  return {
    success: body.result?.isError !== true,
    text
  }
}
