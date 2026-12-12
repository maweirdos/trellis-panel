import { getFiletypeFromFileName } from '@pierre/diffs'
import { bundledLanguagesInfo } from 'shiki/langs'

export interface WorkOutputPresentation {
  readonly id: string
  readonly name: string
  readonly formatted?: string
}

const VUE_BLOCK = /^\s*<(?:template|script|style)(?:\s|>)/im
const TYPE_DECLARATION = /^[ \t]*(?:export\s+)?(?:interface\s+[\w$]+\s*(?:extends\b|\{)|type\s+[\w$]+\s*=|(?:const|let|var)\s+[\w$]+\s*:\s*[\w$]+|import\s+type\s+)/m
const TYPED_ARGUMENT = /\(\s*[\w$]+\??:\s*[\w$]+[^()\n]{0,160}\)\s*(?:=>|\{)/
const JAVASCRIPT = /^\s*(?:export\s+)?(?:(?:const|let|var)\s+[\w$]+\s*=|(?:async\s+)?function\s+[\w$]+\s*\(|import\s+.+\s+from\s+['"])/m

function fileLanguage(file: string, output: string): string | undefined {
  const name = file.split(/[\\/]/).at(-1) ?? ''
  if (/\.(?:txt|log)$/i.test(name)) return undefined
  if (/\.(?:bat|cmd)$/i.test(name)) return 'bat'
  if (/\.svg$/i.test(name)) return 'xml'
  const language = getFiletypeFromFileName(name)
  const known = language === 'text' ? getFiletypeFromFileName(name.toLowerCase()) : language
  if (known !== 'text' && known !== 'vue') return known
  if (VUE_BLOCK.test(output)) return 'vue'
  if (TYPE_DECLARATION.test(output) || TYPED_ARGUMENT.test(output)) return 'typescript'
  if (JAVASCRIPT.test(output)) return 'javascript'
  if (/^\s*(?:async\s+)?def\s+\w+\([^)]*\)\s*(?:->[^:]+)?:/m.test(output)) return 'python'
  if (/^#!.*\b(?:ba|z|k)?sh\b/.test(output)) return 'shellscript'
  return known === 'vue' ? 'vue' : undefined
}

function indentJson(source: string): string | undefined {
  const tokens = source.match(/"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s{}\[\],:"]+/g)
  if (!tokens || tokens.length > 4000) return undefined
  let result = ''
  let depth = 0
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (token === '{' || token === '[') {
      result += token
      if (tokens[index + 1] === '}' || tokens[index + 1] === ']') {
        result += tokens[++index]
        continue
      }
      if (++depth > 32) return undefined
      result += '\n' + '  '.repeat(depth)
    } else if (token === '}' || token === ']') {
      result += '\n' + '  '.repeat(--depth) + token
    } else if (token === ',') result += ',\n' + '  '.repeat(depth)
    else result += token === ':' ? ': ' : token
    if (result.length > 32_000) return undefined
  }
  return result
}

export function workOutputPresentation(output: string, file?: string): WorkOutputPresentation | undefined {
  if (!output || output.length > 32_000) return undefined
  let language = file ? fileLanguage(file, output) : undefined
  let formatted: string | undefined
  if ((!language || language === 'json') && /^\s*[[{]/.test(output)) {
    try {
      JSON.parse(output)
      language = 'json'
      const source = output.trim()
      if (source.length > 60 && !source.includes('\n')) formatted = indentJson(source)
    } catch {
      if (!language) return undefined
    }
  }
  if (!language && /^diff --git .+\r?\n/.test(output)) language = 'diff'
  if (!language) return undefined
  const grammar = bundledLanguagesInfo.find(info => info.id === language || info.aliases?.includes(language))
  return grammar && { id: grammar.id, name: grammar.name, formatted }
}
