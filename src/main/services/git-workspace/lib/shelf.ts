import type { GitWorkspaceShelfEntry } from '@shared/git-workspace'
import { runGit } from './git'

/** Discarded files stay recoverable here. The namespace belongs to this worktree alone and is never pushed. */
export const DISCARDED_REFS = 'refs/worktree/crux/discarded/'
export const DISCARDED_LIMIT = 20
export const DISCARDED_KEEP_MS = 7 * 24 * 60 * 60 * 1000

const SHELF_LIMIT = 50
const SUBJECT = /^(?:WIP on|On) ([^:]+): ?(.*)$/s

export interface ShelfRecord extends GitWorkspaceShelfEntry {
  /** `stash@{n}` or the full discarded ref; positions move, so it is only good inside one queued operation. */
  readonly ref: string
}

function record(kind: ShelfRecord['kind'], ref: string, id: string, seconds: string, subject: string): ShelfRecord {
  const [, branch, label] = SUBJECT.exec(subject.trim()) ?? []
  return { kind, ref, id, at: Number(seconds) * 1000, branch: branch && branch !== '(no branch)' ? branch : null, label: label?.trim() || subject.trim() }
}

export async function readShelf(repoRoot: string): Promise<ShelfRecord[]> {
  const [stashes, discarded] = await Promise.all([
    runGit(repoRoot, ['stash', 'list', `--max-count=${SHELF_LIMIT}`, '-z', '--format=%gd%x1f%H%x1f%ct%x1f%gs']),
    runGit(repoRoot, ['for-each-ref', '--sort=-refname', '--format=%(refname)%1f%(objectname)%1f%(committerdate:unix)%1f%(contents:subject)', DISCARDED_REFS]),
  ])
  const rows = (kind: ShelfRecord['kind'], lines: string[]): ShelfRecord[] => lines.map(line => line.trim()).filter(Boolean).map(line => {
    const [ref, id, seconds, ...subject] = line.split('\x1f')
    return record(kind, ref, id, seconds, subject.join('\x1f'))
  })
  return [...rows('stash', stashes.stdout.split('\0')), ...rows('discard', discarded.stdout.split('\n'))]
}

/** Paths that differ between two trees, a rename counting as both of its names. */
export async function treeChanges(repoRoot: string, from: string, to: string): Promise<string[]> {
  return (await runGit(repoRoot, ['diff-tree', '-r', '--no-renames', '--name-only', '-z', from, to])).stdout.split('\0').filter(Boolean)
}

export async function treePaths(repoRoot: string, tree: string): Promise<string[]> {
  return (await runGit(repoRoot, ['ls-tree', '-r', '--name-only', '-z', tree])).stdout.split('\0').filter(Boolean)
}

/** A shelved commit's parents: the commit it was taken from, its staged state and, when it holds new files, those. */
export async function shelfParents(repoRoot: string, id: string): Promise<{ base: string; staged: string; untracked: string | null } | null> {
  const [, base, staged, untracked, ...rest] = (await runGit(repoRoot, ['rev-list', '--parents', '--max-count=1', id, '--'], { allowFailure: true })).stdout.trim().split(/\s+/)
  return base && staged && rest.length === 0 ? { base, staged, untracked: untracked ?? null } : null
}
