export type MobileRiskLevel = 'high' | 'normal'

export interface MobileRiskAssessment {
  readonly level: MobileRiskLevel
  readonly categoryLabel?: string
  readonly summary?: string
  readonly matchedSignals: readonly string[]
}

interface HighRiskRule {
  readonly categoryLabel: string
  readonly summary: string
  readonly pattern: RegExp
  readonly requiresWriteContext?: boolean
}

/**
 * Mirrors Crux desktop 6-category high-risk command classifier (`approval-risk.ts`).
 * Keeps destructive, irreversible, or credential-writing operations unmistakably guarded on touch screens.
 */
const HIGH_RISK_RULES: readonly HighRiskRule[] = [
  {
    categoryLabel: '不可逆删除',
    summary: '检测到强制或递归删除命令，执行后文件可能无法恢复，请核对目标路径。',
    pattern:
      /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\b|--recursive\b|--force\b)|\b(?:Remove-Item|ri)\b[^\n]*(?:-Recurse\b|-Force\b)|\b(?:rd|rmdir)\s+\/[sq]\b|\b(?:del|erase)\b[^\n]*\/[sqf]\b|\bshutil\.rmtree\b|\bfs\.(?:rmSync|rmdirSync)\s*\(/i,
  },
  {
    categoryLabel: '强制覆写仓库',
    summary: '检测到会改写历史或丢失本地未提交改动的 Git 命令，请确认目标分支。',
    pattern:
      /\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?\b|\s-f(?:\s|$))|\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-[a-zA-Z]*f|\bgit\s+(?:checkout|restore)\s+--\s*\.|\bgit\s+branch\s+-D\b/i,
  },
  {
    categoryLabel: '数据库破坏操作',
    summary: '检测到删表、清表或无条件删除语句，可能导致不可逆的数据丢失。',
    pattern:
      /\bDROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX)\b|\bTRUNCATE\s+TABLE\b|\bDELETE\s+FROM\s+[`"'[\]\w.]+\s*(?:;|$)/i,
  },
  {
    categoryLabel: '远程脚本执行',
    summary: '检测到直接将远程内容通过管道送入脚本解释器执行，存在执行未审查代码的风险。',
    pattern:
      /\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba|z)?sh\b|\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest)\b[^\n|]*\|\s*(?:iex|Invoke-Expression)\b/i,
  },
  {
    categoryLabel: '系统与权限变更',
    summary: '检测到修改系统注册表、全局权限或强制终止进程的高权限操作。',
    pattern:
      /\breg\s+(?:delete|add)\b|\bRemove-ItemProperty\b|\b(?:chmod|chown)\s+-R\b|\bicacls\b[^\n]*\/(?:grant|deny|remove|reset)|\btaskkill\b[^\n]*\/f\b|\b(?:diskpart|format\s+[a-z]:|shutdown\s+\/[sr])\b/i,
  },
  {
    categoryLabel: '敏感凭据修改',
    summary: '检测到涉及环境变量或密钥凭据文件的写入操作，请核对变更范围与内容。',
    requiresWriteContext: true,
    pattern:
      /(?:^|[\s"'/\\])(?:\.env(?:\.[a-zA-Z0-9_-]+)?|id_rsa|id_ed25519|authorized_keys|credentials\.json|secrets?\.(?:json|ya?ml|toml)|\.npmrc|\.pypirc)(?:$|[\s"'])/i,
  },
]

const WRITE_CONTEXT_RE =
  /(?:修改文件|写入文件|删除文件|Edit file|Write file|Delete file|>\s*\S|\b(?:tee|Set-Content|Out-File|Add-Content|mv|cp|sed\s+-i)\b)/i

const APPROVAL_COMMAND_PREFIX_RE =
  /^(运行命令|执行命令|读取文件|修改文件|写入文件|删除文件|网络请求|访问文件|调用工具|Run command|Execute command|Read file|Edit file|Write file)\s*[:：]\s*([\s\S]+)$/i

function normalizeSignal(raw: string): string {
  const compact = raw.replace(/\s+/g, ' ').trim()
  return compact.length > 42 ? `${compact.slice(0, 41)}…` : compact
}

export function assessApprovalRisk(input: {
  readonly title?: string
  readonly details?: string
  readonly requestKind?: string
  readonly serverLevel?: 'low' | 'medium' | 'high'
  readonly serverReason?: string
}): MobileRiskAssessment {
  const title = input.title?.trim() ?? ''
  const details = input.details?.trim() ?? ''
  const combined = details ? `${title}\n${details}` : title

  const hasWriteContext = input.requestKind === 'file-change' || WRITE_CONTEXT_RE.test(combined)
  const matchedRules: HighRiskRule[] = []
  const signals: string[] = []
  const seen = new Set<string>()

  if (combined) {
    for (const rule of HIGH_RISK_RULES) {
      if (rule.requiresWriteContext && !hasWriteContext) continue
      const match = rule.pattern.exec(combined)
      if (!match) continue
      matchedRules.push(rule)
      const signal = normalizeSignal(match[0])
      if (signal && !seen.has(signal) && signals.length < 2) {
        seen.add(signal)
        signals.push(signal)
      }
    }
  }

  if (matchedRules.length > 0) {
    const primary = matchedRules[0]
    return {
      level: 'high',
      categoryLabel: primary.categoryLabel,
      summary: primary.summary,
      matchedSignals: signals,
    }
  }

  if (input.serverLevel === 'high') {
    return {
      level: 'high',
      categoryLabel: '高危操作',
      summary: input.serverReason ?? '该操作具有较高影响范围，请仔细核对完整命令与参数后再放行。',
      matchedSignals: [],
    }
  }

  return { level: 'normal', matchedSignals: [] }
}

export function formatApprovalPresentation(
  rawTitle?: string,
  rawDetails?: string,
): { readonly headline: string; readonly detailText?: string } {
  const title = rawTitle?.trim() ?? ''
  const details = rawDetails?.trim() ?? ''
  if (!title) return { headline: '请求执行操作', detailText: details || undefined }
  const matched = APPROVAL_COMMAND_PREFIX_RE.exec(title)
  if (matched) {
    const actionLabel = matched[1].trim()
    const commandPart = matched[2].trim()
    const combinedDetail = details && details !== commandPart ? `${commandPart}\n\n${details}` : commandPart
    return { headline: actionLabel, detailText: combinedDetail }
  }
  return { headline: title, detailText: details || undefined }
}
