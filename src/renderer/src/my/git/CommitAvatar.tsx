import type { JSX } from 'react'
import { clsx } from 'clsx'
import type { GitCommitCoAuthor } from '@shared/git-readonly'
import { ToolBrandIcon } from '../../components/ToolBrandIcon'

const AVATAR_TONES = [
  { bg: 'var(--my-bg-layer-3)', text: 'var(--my-txt-secondary)' },
  { bg: 'var(--my-label-indigo-bg)', text: 'var(--my-label-indigo-text)' },
  { bg: 'var(--my-label-emerald-bg)', text: 'var(--my-label-emerald-text)' },
  { bg: 'var(--my-label-orange-bg)', text: 'var(--my-label-orange-text)' },
  { bg: 'var(--my-label-purple-bg)', text: 'var(--my-label-purple-text)' },
  { bg: 'var(--my-label-crimson-bg)', text: 'var(--my-label-crimson-text)' },
  { bg: 'var(--my-label-pink-bg)', text: 'var(--my-label-pink-text)' },
  { bg: 'var(--my-label-yellow-bg)', text: 'var(--my-label-yellow-text)' }
] as const

function hashAuthor(seed: string): number {
  let hash = 2166136261
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

export function authorInitials(name: string): string {
  const cleaned = name.trim()
  if (!cleaned) return '?'
  // CJK characters: take the first character cleanly.
  if (/[\u4e00-\u9fff]/.test(cleaned)) {
    const chars = cleaned.replace(/\s+/g, '')
    return chars.slice(0, 1)
  }
  const parts = cleaned.split(/[\s._-]+/).filter(Boolean)
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase()
  }
  return cleaned.slice(0, 2).toUpperCase()
}

export function primaryAiCoAuthor(coAuthors?: readonly GitCommitCoAuthor[]): GitCommitCoAuthor | undefined {
  return coAuthors?.find((entry) => Boolean(entry.aiToolId))
}

export function CommitAvatar({
  name,
  email,
  coAuthors,
  size = 20,
  className
}: {
  name: string
  email?: string
  coAuthors?: readonly GitCommitCoAuthor[]
  size?: number
  className?: string
}): JSX.Element {
  const tone = AVATAR_TONES[hashAuthor((email || name).toLowerCase()) % AVATAR_TONES.length]
  const aiCoAuthor = primaryAiCoAuthor(coAuthors)
  const badgeSize = size >= 28 ? 14 : 11
  const initials = authorInitials(name)

  return (
    <span
      className={clsx('my-git-avatar', className)}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <span
        className="my-git-avatar-disc"
        style={{
          width: size,
          height: size,
          background: tone.bg,
          color: tone.text,
          fontSize: Math.max(8.5, Math.round(size * (aiCoAuthor ? 0.36 : 0.42))),
          paddingRight: aiCoAuthor && size < 26 ? 2 : 0,
          paddingBottom: aiCoAuthor && size < 26 ? 1 : 0
        }}
      >
        {initials}
      </span>
      {aiCoAuthor?.aiToolId && (
        <span
          className="my-git-avatar-coauthor"
          style={{ width: badgeSize, height: badgeSize }}
        >
          <ToolBrandIcon brand={aiCoAuthor.aiToolId} size={Math.max(8, badgeSize - 2)} />
        </span>
      )}
    </span>
  )
}
