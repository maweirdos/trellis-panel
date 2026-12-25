import { stripVTControlCharacters } from 'node:util'
import type { AcpStartup } from './v2/client'
import { AcpProtocolError } from './v2/errors'

const MAX_SIGN_IN_LINE = 32 * 1024
const SIGN_IN_PROMPT = 'Please visit the following URL to authorize the application:'
const SIGN_IN_REQUIRED = {
  code: -32000,
  message: 'Gemini CLI 未登录，请在本机终端完成登录后重试。',
}

function terminalText(line: string): string {
  return stripVTControlCharacters(line.replaceAll('\x1b[<u', '')).trim()
}

function isSignInUrl(text: string): boolean {
  if (!/^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?[^\s#\\]+$/u.test(text)) return false
  const redirects = new URL(text).searchParams.getAll('redirect_uri')
  return redirects.length === 1 && redirects[0] === 'https://codeassist.google.com/authcode'
}

function sanitizeError(error: AcpProtocolError): AcpProtocolError {
  if (error.type !== 'E_REMOTE') return error
  const { method, code } = error.details
  const text = terminalText(error.message)
  const message = !/https?:|accounts\.google\.com/iu.test(text) ? text
    : code === SIGN_IN_REQUIRED.code ? SIGN_IN_REQUIRED.message : 'Gemini CLI 拒绝了连接请求。'
  return new AcpProtocolError(error.type, message, { method, code })
}

export function geminiStartup(stderr: NodeJS.ReadableStream | null): AcpStartup {
  const decoder = new TextDecoder()
  let promptSeen = false
  let tail = ''
  let cut = false
  let signedOut: () => void
  const failure = new Promise<typeof SIGN_IN_REQUIRED>(resolve => {
    signedOut = () => resolve(SIGN_IN_REQUIRED)
  })
  const dispose = (): void => {
    stderr?.off('data', onData)
    stderr?.off('end', finishLine)
    stderr?.off('close', dispose)
    tail = ''
  }
  const finishLine = (): void => {
    if (!cut && isSignInUrl(terminalText(tail))) signedOut()
    tail = ''
    cut = false
  }
  const onData = (chunk: Uint8Array | string): void => {
    const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    let offset = 0
    for (const match of text.matchAll(/[\r\n]/gu)) {
      if (!cut && tail.length + match.index - offset <= MAX_SIGN_IN_LINE) {
        tail += text.slice(offset, match.index)
      } else cut = true
      finishLine()
      offset = match.index + 1
    }
    if (tail.length + text.length - offset > MAX_SIGN_IN_LINE) cut = true
    if (!cut) tail += text.slice(offset)
  }
  stderr?.on('data', onData)
  stderr?.once('end', finishLine)
  stderr?.once('close', dispose)
  return {
    failure,
    dispose,
    sanitizeError,
    inspectLine(line) {
      if (line.length <= MAX_SIGN_IN_LINE) {
        const text = terminalText(line)
        if (!text) return 'pending'
        if (!promptSeen && text === SIGN_IN_PROMPT) {
          promptSeen = true
          return 'pending'
        }
        if (isSignInUrl(text)) return SIGN_IN_REQUIRED
      }
      dispose()
      return undefined
    },
  }
}
