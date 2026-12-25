import { clsx } from 'clsx'
import type { JSX } from 'react'
import type { TerminalShellKind } from '@shared/terminal'

export interface TerminalShellIconProps {
  readonly kind?: TerminalShellKind
  readonly name?: string
  readonly size?: number
  readonly className?: string
}

function resolveKind(kind?: TerminalShellKind, name?: string): TerminalShellKind | 'zsh' | 'bash' {
  if (kind === 'pwsh' || kind === 'powershell' || kind === 'git-bash' || kind === 'cmd' || kind === 'wsl') {
    return kind
  }
  if (name) {
    if (/powershell\s*7|pwsh/iu.test(name)) return 'pwsh'
    if (/powershell/iu.test(name)) return 'powershell'
    if (/git\s*bash/iu.test(name)) return 'git-bash'
    if (/cmd|命令提示符|command\s*prompt/iu.test(name)) return 'cmd'
    if (/wsl|ubuntu|debian|alpine/iu.test(name)) return 'wsl'
    if (/zsh/iu.test(name)) return 'zsh'
    if (/bash|\bsh\b/iu.test(name)) return 'bash'
  }
  return 'custom'
}

/**
 * Token-driven crisp 16x16 shell identity glyphs (light / dark / midnight safe).
 * Zero raw hex literals: consumes Crux semantic tokens so every shell is instantly
 * distinguishable at 12-14px without visual noise.
 */
export function TerminalShellIcon({
  kind,
  name,
  size = 14,
  className,
}: TerminalShellIconProps): JSX.Element {
  const resolved = resolveKind(kind, name)
  const commonProps = {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    'aria-hidden': true as const,
    className: clsx('my-terminal-shell-icon shrink-0', className),
  }

  // PowerShell 7 (Core): slanted dark monochrome parallelogram badge + crisp >_
  if (resolved === 'pwsh') {
    return (
      <svg {...commonProps} data-shell-kind="pwsh">
        <path
          d="M4.15 2.4h9.55a1.1 1.1 0 0 1 1.07 1.35l-1.92 8.5a1.1 1.1 0 0 1-1.07.85H2.23a1.1 1.1 0 0 1-1.07-1.35l1.92-8.5A1.1 1.1 0 0 1 4.15 2.4Z"
          fill="var(--my-txt-primary)"
        />
        <path
          d="M5.45 5.65 8.2 7.85 5.15 10.1"
          stroke="var(--my-bg-panel)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M8.35 10.15h2.5"
          stroke="var(--my-bg-panel)"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    )
  }

  // Windows PowerShell 5.1: slanted blue PowerShell badge + crisp >_
  if (resolved === 'powershell') {
    return (
      <svg {...commonProps} data-shell-kind="powershell">
        <path
          d="M4.15 2.4h9.55a1.1 1.1 0 0 1 1.07 1.35l-1.92 8.5a1.1 1.1 0 0 1-1.07.85H2.23a1.1 1.1 0 0 1-1.07-1.35l1.92-8.5A1.1 1.1 0 0 1 4.15 2.4Z"
          fill="var(--my-bg-info-primary)"
        />
        <path
          d="M5.45 5.65 8.2 7.85 5.15 10.1"
          stroke="var(--my-bg-panel)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M8.35 10.15h2.5"
          stroke="var(--my-bg-panel)"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    )
  }

  // Git Bash: rotated Git diamond emblem in warm token orange-red + 3-node branch
  if (resolved === 'git-bash') {
    return (
      <svg {...commonProps} data-shell-kind="git-bash">
        <rect
          x="3.1"
          y="3.1"
          width="9.8"
          height="9.8"
          rx="1.8"
          transform="rotate(45 8 8)"
          fill="color-mix(in oklab, var(--my-bg-danger-primary) 55%, var(--my-bg-warning-primary))"
        />
        <path
          d="M6.4 4.35 8 5.95v4.3M8 6.45l2.15 2.15"
          stroke="var(--my-txt-on-color)"
          strokeWidth="1.25"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="8" cy="5.9" r="1.15" fill="var(--my-txt-on-color)" />
        <circle cx="8" cy="10.45" r="1.15" fill="var(--my-txt-on-color)" />
        <circle cx="10.25" cy="8.7" r="1.15" fill="var(--my-txt-on-color)" />
      </svg>
    )
  }

  // Command Prompt (cmd.exe): classic square terminal window with titlebar strip + >_
  if (resolved === 'cmd') {
    return (
      <svg {...commonProps} data-shell-kind="cmd">
        <rect
          x="1.75"
          y="2.5"
          width="12.5"
          height="11"
          rx="2.1"
          stroke="var(--my-txt-icon-secondary)"
          strokeWidth="1.25"
        />
        <path
          d="M2.25 4.85h11.5"
          stroke="var(--my-txt-icon-secondary)"
          strokeWidth="1.2"
        />
        <path
          d="M4.75 7.45 6.8 9.05 4.75 10.65"
          stroke="var(--my-txt-primary)"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M8.1 10.7h2.75"
          stroke="var(--my-txt-primary)"
          strokeWidth="1.35"
          strokeLinecap="round"
        />
      </svg>
    )
  }

  // WSL / Linux: emerald rounded badge with $_ prompt
  if (resolved === 'wsl') {
    return (
      <svg {...commonProps} data-shell-kind="wsl">
        <rect
          x="1.75"
          y="2.25"
          width="12.5"
          height="11.5"
          rx="2.5"
          fill="var(--my-bg-success-primary)"
        />
        <path
          d="M6.4 5.1v5.8M7.8 6.45c0-.6-.6-.95-1.4-.95-.85 0-1.45.38-1.45.95 0 .62.55.9 1.45 1.1.95.22 1.5.5 1.5 1.15 0 .65-.65 1.05-1.5 1.05-.9 0-1.5-.38-1.55-1"
          stroke="var(--my-bg-panel)"
          strokeWidth="1.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M9.4 10.2h2.2"
          stroke="var(--my-bg-panel)"
          strokeWidth="1.35"
          strokeLinecap="round"
        />
      </svg>
    )
  }

  // POSIX zsh / bash / sh / generic shell
  return (
    <svg {...commonProps} data-shell-kind={resolved}>
      <rect
        x="1.75"
        y="2.5"
        width="12.5"
        height="11"
        rx="2.2"
        stroke="var(--my-txt-icon-secondary)"
        strokeWidth="1.25"
      />
      {resolved === 'zsh' ? (
        <>
          <circle cx="5.2" cy="6.4" r="0.85" fill="var(--my-txt-primary)" />
          <circle cx="8.1" cy="9.6" r="0.85" fill="var(--my-txt-primary)" />
          <path
            d="M8.2 6.05 5.1 9.95"
            stroke="var(--my-txt-primary)"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
          <path
            d="M9.6 10.1h1.85"
            stroke="var(--my-txt-primary)"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </>
      ) : (
        <>
          <path
            d="M4.8 6.2 7.1 8 4.8 9.8"
            stroke="var(--my-txt-primary)"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M8.3 9.95h2.6"
            stroke="var(--my-txt-primary)"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
        </>
      )}
    </svg>
  )
}
