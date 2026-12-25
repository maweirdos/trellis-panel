import type { ILink, ILinkProvider, Terminal } from '@xterm/xterm'

/**
 * Custom xterm.js link provider for Windows absolute paths (`D:\foo\bar.ts:42:10`,
 * `C:/proj/a.tsx(12,4)`) and repo-relative file paths (`src/renderer/src/App.tsx:18`).
 */

export interface TerminalFileLinkHit {
  readonly rawPath: string
  readonly line?: number
  readonly column?: number
}

// Matches Windows drive paths and common relative source paths with optional :line[:col] or (line,col).
const FILE_LINK_REGEX =
  /(?:[a-zA-Z]:[\\/][^\s"'`<>|*?()[\]]+|\.{0,2}[\\/](?:[^\s"'`<>|*?()[\]]+[\\/])+[^\s"'`<>|*?()[\]]+|[a-zA-Z0-9_@.-]+(?:[\\/][a-zA-Z0-9_@.-]+)+\.[a-zA-Z0-9]{1,8})(?::(\d+)(?::(\d+))?|\((\d+)(?:,(\d+))?\))?/gu

function trimTrailingPunctuation(token: string): string {
  return token.replace(/[.,;:'")\]}>]+$/u, '')
}

function parseLinkMatch(raw: string, lineA?: string, colA?: string, lineB?: string, colB?: string): TerminalFileLinkHit | null {
  const cleaned = trimTrailingPunctuation(raw)
  if (!cleaned || /^https?:\/\//iu.test(cleaned)) return null
  const stripped = cleaned.replace(/(?::\d+(?::\d+)?|\(\d+(?:,\d+)?\))$/u, '')
  if (!stripped || stripped.length < 3) return null
  // Require either a Windows drive prefix or a recognizable file extension.
  const hasDrive = /^[a-zA-Z]:[\\/]/u.test(stripped)
  const hasExtension = /\.[a-zA-Z0-9]{1,8}$/u.test(stripped)
  if (!hasDrive && !hasExtension) return null
  const lineRaw = lineA ?? lineB
  const colRaw = colA ?? colB
  const line = lineRaw ? Number.parseInt(lineRaw, 10) : undefined
  const column = colRaw ? Number.parseInt(colRaw, 10) : undefined
  return {
    rawPath: stripped,
    line: Number.isFinite(line) ? line : undefined,
    column: Number.isFinite(column) ? column : undefined,
  }
}

export function createTerminalFileLinkProvider(
  terminal: Terminal,
  onActivate: (hit: TerminalFileLinkHit, event: MouseEvent) => void,
): ILinkProvider {
  return {
    provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void): void {
      const line = terminal.buffer.active.getLine(bufferLineNumber - 1)
      if (!line) {
        callback(undefined)
        return
      }
      const text = line.translateToString(true)
      if (!text) {
        callback(undefined)
        return
      }

      const links: ILink[] = []
      FILE_LINK_REGEX.lastIndex = 0
      let match = FILE_LINK_REGEX.exec(text)
      while (match !== null) {
        const fullText = match[0]
        const hit = parseLinkMatch(fullText, match[1], match[2], match[3], match[4])
        if (hit) {
          const trimmedLength = trimTrailingPunctuation(fullText).length
          const startX = match.index + 1
          const endX = startX + trimmedLength - 1
          links.push({
            text: fullText.slice(0, trimmedLength),
            range: {
              start: { x: startX, y: bufferLineNumber },
              end: { x: endX, y: bufferLineNumber },
            },
            activate: (event: MouseEvent) => {
              onActivate(hit, event)
            },
          })
        }
        match = FILE_LINK_REGEX.exec(text)
      }
      callback(links.length > 0 ? links : undefined)
    },
  }
}
