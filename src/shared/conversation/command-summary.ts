export const COMMAND_SUMMARY_LIMIT = 240

const SHELL_WRAPPER_PREFIX = /^(?:["']?(?:(?:[a-z]:[\\/]+|\/)?(?:[^\r\n"']*[\\/])?)?(?:pwsh|powershell)(?:\.exe)?["']?(?:\s+-(?:nologo|noprofile|noninteractive|sta|mta|executionpolicy\s+\S+))*\s+-(?:c|command)\s+|["']?(?:(?:[a-z]:[\\/]+|\/)?(?:[^\r\n"']*[\\/])?)?cmd(?:\.exe)?["']?(?:\s+\/[a-z])*\s+\/c\s+|["']?(?:\/usr\/bin\/env\s+)?(?:\/[^\s"']*\/)?(?:bash|sh|zsh)["']?\s+-[a-z]*c\s+)/i

export function stripShellWrapper(raw?: string | null): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const stripped = trimmed.replace(SHELL_WRAPPER_PREFIX, '').trim()
  if (!stripped || stripped === trimmed) return trimmed
  const first = stripped[0]
  if (first !== '"' && first !== "'") return stripped
  if (stripped.endsWith(first)) return stripped.slice(1, -1).replace(/\\"/g, '"').trim() || trimmed
  return stripped.slice(1).includes(first) ? stripped : stripped.slice(1).trim() || trimmed
}

export function tokenizeSimpleShell(command: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (const character of command) {
    if (quote) {
      if (character === quote) quote = null
      else current += character
    } else if (character === '"' || character === "'") {
      quote = character
    } else if (/\s/.test(character)) {
      if (current) tokens.push(current)
      current = ''
    } else current += character
  }
  if (current) tokens.push(current)
  return tokens
}

const LINE_FILTER = /^(?:(?:select-object|select)(?:\s+-(?:first|last|skip|skiplast)\s+\d+)+|(?:head|tail)(?:\s+(?:-n\s+)?[+-]?\d+)?)$/i
const READ_OPTION_VALUE = /^-(?:encoding|totalcount|readcount|tail|first|last|filter|include|exclude|delimiter|stream|-lines|-bytes|-language|-line-range)$/i

export function readCommandFile(command: string): string | undefined {
  if (!/^(?:cat|get-content|head|tail|sed|nl|bat)\s/i.test(command) || /[;\r\n>&`]/.test(command) || command.includes('$(')) return undefined
  const [source, ...filters] = command.split('|')
  if (filters.some(filter => !LINE_FILTER.test(filter.trim()))) return undefined
  const tokens = tokenizeSimpleShell(source)
  const reader = tokens[0].toLowerCase()
  let sedExpression = reader === 'sed'
  let file: string | undefined
  for (let index = 1; index < tokens.length; index++) {
    const token = tokens[index]
    if (READ_OPTION_VALUE.test(token) || (reader === 'head' || reader === 'tail') && /^-[nc]$/.test(token)
      || reader === 'bat' && (token === '-l' || token === '-r')) {
      index++
      continue
    }
    if (token.startsWith('-')) continue
    if (sedExpression) {
      if (!/^\d+(?:,(?:\d+|\$))?p$/.test(token)) return undefined
      sedExpression = false
      continue
    }
    if (file || /[*?,]/.test(token)) return undefined
    file = token
  }
  return file
}
