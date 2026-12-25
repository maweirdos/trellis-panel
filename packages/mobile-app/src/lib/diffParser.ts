export interface ParsedDiffLine {
  readonly kind: 'ctx' | 'add' | 'del' | 'hunk'
  readonly oldLine: number | null
  readonly newLine: number | null
  readonly text: string
}

export interface ParsedDiffFile {
  readonly path: string
  readonly additions: number
  readonly deletions: number
  readonly lines: readonly ParsedDiffLine[]
}

const HUNK_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/

function cleanDiffPath(raw: string): string {
  const trimmed = raw.trim().replace(/^"(.*)"$/, '$1')
  return trimmed.replace(/^[ab]\//, '')
}

/**
 * Lightweight, zero-dependency Unified Diff splitter & line-number parser
 * optimized for smooth mobile touch rendering without heavy syntax highlighters.
 */
export function parseUnifiedDiff(diffText: string): readonly ParsedDiffFile[] {
  if (!diffText.trim()) return []
  const rawLines = diffText.replace(/\r\n/g, '\n').split('\n')
  const files: ParsedDiffFile[] = []

  let currentPath = ''
  let currentLines: ParsedDiffLine[] = []
  let additions = 0
  let deletions = 0
  let oldLn = 0
  let newLn = 0
  let inHunk = false

  const flush = (): void => {
    if (!currentPath && currentLines.length === 0) return
    files.push({
      path: currentPath || '变更内容',
      additions,
      deletions,
      lines: currentLines,
    })
    currentPath = ''
    currentLines = []
    additions = 0
    deletions = 0
    oldLn = 0
    newLn = 0
    inHunk = false
  }

  for (const line of rawLines) {
    if (line.startsWith('diff --git ')) {
      flush()
      const parts = line.slice('diff --git '.length).split(' ')
      if (parts.length >= 2) {
        currentPath = cleanDiffPath(parts.slice(1).join(' '))
      }
      continue
    }
    if (line.startsWith('+++ ')) {
      const candidate = line.slice(4).trim()
      if (candidate && candidate !== '/dev/null') {
        currentPath = cleanDiffPath(candidate)
      }
      continue
    }
    if (line.startsWith('--- ')) {
      if (!currentPath) {
        const candidate = line.slice(4).trim()
        if (candidate && candidate !== '/dev/null') {
          currentPath = cleanDiffPath(candidate)
        }
      }
      continue
    }
    if (
      line.startsWith('index ') ||
      line.startsWith('new file mode') ||
      line.startsWith('deleted file mode') ||
      line.startsWith('old mode') ||
      line.startsWith('new mode') ||
      line.startsWith('similarity index') ||
      line.startsWith('rename from') ||
      line.startsWith('rename to') ||
      line.startsWith('Binary files')
    ) {
      continue
    }

    const hunk = HUNK_RE.exec(line)
    if (hunk) {
      oldLn = Number(hunk[1])
      newLn = Number(hunk[2])
      inHunk = true
      currentLines.push({
        kind: 'hunk',
        oldLine: null,
        newLine: null,
        text: line,
      })
      continue
    }

    if (!inHunk) continue

    if (line.startsWith('+')) {
      additions += 1
      currentLines.push({
        kind: 'add',
        oldLine: null,
        newLine: newLn,
        text: line.slice(1),
      })
      newLn += 1
    } else if (line.startsWith('-')) {
      deletions += 1
      currentLines.push({
        kind: 'del',
        oldLine: oldLn,
        newLine: null,
        text: line.slice(1),
      })
      oldLn += 1
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file"
      currentLines.push({
        kind: 'ctx',
        oldLine: null,
        newLine: null,
        text: line,
      })
    } else {
      currentLines.push({
        kind: 'ctx',
        oldLine: oldLn,
        newLine: newLn,
        text: line.startsWith(' ') ? line.slice(1) : line,
      })
      oldLn += 1
      newLn += 1
    }
  }

  flush()
  return files
}
