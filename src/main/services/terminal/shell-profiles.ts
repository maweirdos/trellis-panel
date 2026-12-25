import { execFile } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { TerminalShellKind, TerminalShellProfile } from '@shared/terminal'

const WSL_PROBE_TIMEOUT_MS = 1_500
const WHERE_TIMEOUT_MS = 1_500

let cachedProfiles: readonly TerminalShellProfile[] | null = null

function existingFile(candidate?: string | null): string | null {
  if (!candidate || !isAbsolute(candidate)) return null
  try {
    if (!existsSync(candidate)) return null
    const real = realpathSync.native(candidate)
    return statSync(real).isFile() ? real : null
  } catch {
    return null
  }
}

function searchPathExecutables(names: readonly string[]): string[] {
  const pathEnv = process.env.PATH ?? process.env.Path ?? ''
  const delimiter = process.platform === 'win32' ? ';' : ':'
  const found: string[] = []
  const seen = new Set<string>()
  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, '')
    if (!dir || !isAbsolute(dir)) continue
    for (const name of names) {
      const hit = existingFile(join(dir, name))
      if (!hit) continue
      const key = process.platform === 'win32' ? hit.toLowerCase() : hit
      if (!seen.has(key)) {
        seen.add(key)
        found.push(hit)
      }
    }
  }
  return found
}

function runCommandQuiet(
  executable: string,
  args: readonly string[],
  timeoutMs: number,
  encoding: BufferEncoding | 'buffer' = 'utf8',
): Promise<{ ok: boolean; stdout: string | Buffer }> {
  return new Promise((resolvePromise) => {
    execFile(
      executable,
      [...args],
      {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
        encoding: encoding === 'buffer' ? 'buffer' : encoding,
      },
      (error, stdout) => {
        if (error) {
          resolvePromise({ ok: false, stdout: encoding === 'buffer' ? Buffer.alloc(0) : '' })
          return
        }
        resolvePromise({ ok: true, stdout: stdout ?? (encoding === 'buffer' ? Buffer.alloc(0) : '') })
      },
    )
  })
}

function findGitBashExecutable(): string | null {
  const candidates: string[] = []
  const gitHits = searchPathExecutables(['git.exe'])
  for (const gitExe of gitHits) {
    const gitDir = dirname(gitExe)
    const parentDir = resolve(gitDir, '..')
    const grandParentDir = resolve(parentDir, '..')
    candidates.push(
      join(parentDir, 'bin', 'bash.exe'),
      join(parentDir, 'usr', 'bin', 'bash.exe'),
      join(grandParentDir, 'bin', 'bash.exe'),
      join(grandParentDir, 'usr', 'bin', 'bash.exe'),
    )
  }

  const roots = [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs') : undefined,
  ]
  for (const root of roots) {
    if (!root) continue
    candidates.push(
      join(root, 'Git', 'bin', 'bash.exe'),
      join(root, 'Git', 'usr', 'bin', 'bash.exe'),
    )
  }

  for (const candidate of candidates) {
    const hit = existingFile(candidate)
    if (hit) return hit
  }
  return null
}

async function detectWslDistros(wslExe: string): Promise<string[]> {
  const result = await runCommandQuiet(wslExe, ['--list', '--quiet'], WSL_PROBE_TIMEOUT_MS, 'buffer')
  if (!result.ok || !Buffer.isBuffer(result.stdout) || result.stdout.length === 0) {
    return []
  }
  const buf = result.stdout
  // wsl.exe --list 在 Windows 下默认输出 UTF-16LE（可能带 BOM），兼容纯 UTF-8 环境
  const hasNullBytes = buf.includes(0)
  const decoded = hasNullBytes
    ? buf.toString('utf16le').replace(/^\uFEFF/, '')
    : buf.toString('utf8').replace(/^\uFEFF/, '')
  return decoded
    .split(/\r?\n/)
    .map((line) => line.replace(/\0/g, '').trim())
    .filter((line) => line.length > 0 && !/^docker-desktop(?:-data)?$/i.test(line))
}

async function detectWindowsProfiles(): Promise<TerminalShellProfile[]> {
  const profiles: TerminalShellProfile[] = []
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'

  const pushProfile = (
    id: string,
    name: string,
    kind: TerminalShellKind,
    executable: string,
    args: readonly string[],
    iconHint?: string,
  ): void => {
    profiles.push({
      id,
      name,
      kind,
      executable,
      args,
      isDefault: profiles.length === 0,
      ...(iconHint ? { iconHint } : {}),
    })
  }

  // 1. PowerShell 7 (pwsh)
  const pwshCandidates = [
    ...searchPathExecutables(['pwsh.exe']),
    join(programFiles, 'PowerShell', '7', 'pwsh.exe'),
    join(programFiles, 'PowerShell', '7-preview', 'pwsh.exe'),
    ...(process.env.LOCALAPPDATA
      ? [join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'pwsh.exe')]
      : []),
  ]
  for (const candidate of pwshCandidates) {
    const hit = existingFile(candidate)
    if (hit) {
      pushProfile('pwsh', 'PowerShell 7', 'pwsh', hit, ['-NoLogo'], 'pwsh')
      break
    }
  }

  // 2. Windows PowerShell 5.1
  const winPs = existingFile(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))
  if (winPs) {
    pushProfile('powershell', 'Windows PowerShell', 'powershell', winPs, ['-NoLogo'], 'powershell')
  }

  // 3. Git Bash（动态基于 PATH 中 git.exe 反推，不硬编码 C:\Program Files\Git）
  const gitBash = findGitBashExecutable()
  if (gitBash) {
    pushProfile('git-bash', 'Git Bash', 'git-bash', gitBash, ['--login', '-i'], 'bash')
  }

  // 4. Command Prompt（自动切换 UTF-8 代码页 65001）
  const cmdExe = existingFile(process.env.COMSPEC) ?? existingFile(join(systemRoot, 'System32', 'cmd.exe'))
  if (cmdExe) {
    pushProfile('cmd', 'Command Prompt', 'cmd', cmdExe, ['/K', 'chcp 65001>nul'], 'cmd')
  }

  // 5. WSL（带 1.5s 超时防未配置环境卡顿）
  const wslExe = existingFile(join(systemRoot, 'System32', 'wsl.exe'))
  if (wslExe) {
    const distros = await detectWslDistros(wslExe)
    if (distros.length > 0) {
      pushProfile('wsl', `WSL (${distros[0]})`, 'wsl', wslExe, ['-d', distros[0]], 'wsl')
    }
  }

  // 兜底：若 where.exe 能发现 pwsh 且上述路径未覆盖
  if (profiles.length === 0) {
    const whereCmd = await runCommandQuiet('where.exe', ['cmd.exe'], WHERE_TIMEOUT_MS)
    const fallback = typeof whereCmd.stdout === 'string' ? existingFile(whereCmd.stdout.split(/\r?\n/)[0]?.trim()) : null
    if (fallback) {
      pushProfile('cmd', 'Command Prompt', 'cmd', fallback, ['/K', 'chcp 65001>nul'], 'cmd')
    }
  }

  return profiles
}

function detectPosixProfiles(): TerminalShellProfile[] {
  const candidates: Array<{ id: string; name: string; kind: TerminalShellKind; paths: string[] }> = [
    { id: 'zsh', name: 'Zsh', kind: 'custom', paths: ['/bin/zsh', '/usr/bin/zsh'] },
    { id: 'bash', name: 'Bash', kind: 'custom', paths: ['/bin/bash', '/usr/bin/bash'] },
    { id: 'sh', name: 'sh', kind: 'custom', paths: ['/bin/sh'] },
  ]
  const envShell = existingFile(process.env.SHELL)
  const profiles: TerminalShellProfile[] = []
  if (envShell) {
    const base = envShell.split('/').pop() || 'shell'
    profiles.push({
      id: `default-${base}`,
      name: base,
      kind: 'custom',
      executable: envShell,
      args: ['-l'],
      isDefault: true,
    })
  }
  for (const item of candidates) {
    for (const candidate of item.paths) {
      const hit = existingFile(candidate)
      if (!hit || profiles.some((p) => p.executable === hit)) continue
      profiles.push({
        id: item.id,
        name: item.name,
        kind: item.kind,
        executable: hit,
        args: ['-l'],
        isDefault: profiles.length === 0,
      })
      break
    }
  }
  return profiles
}

export async function detectShellProfiles(refresh = false): Promise<readonly TerminalShellProfile[]> {
  if (!refresh && cachedProfiles) {
    return cachedProfiles
  }
  const detected = process.platform === 'win32'
    ? await detectWindowsProfiles()
    : detectPosixProfiles()
  cachedProfiles = detected
  return detected
}

export async function resolveShellProfile(profileId?: string): Promise<TerminalShellProfile> {
  const profiles = await detectShellProfiles(false)
  if (profiles.length === 0) {
    throw new Error('未检测到可用的本机 Shell 环境')
  }
  if (profileId) {
    const matched = profiles.find((item) => item.id === profileId)
    if (matched) return matched
    const refreshed = await detectShellProfiles(true)
    const matchedRefreshed = refreshed.find((item) => item.id === profileId)
    if (matchedRefreshed) return matchedRefreshed
    throw new Error(`未找到指定的终端配置：${profileId}`)
  }
  return profiles.find((item) => item.isDefault) ?? profiles[0]
}
