import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readGit } from '@main/services/git-readonly-reader'
import { workbenchFiles, workbenchPathAllowed } from './files'

const LIST_BYTES = 16 * 1024 * 1024
const LIST_TTL_MS = 20_000
const MAX_LISTS = 4
const MAX_FOLDERS = 400
const MAX_RESULTS = 30
const lists = new Map<string, { readonly at: number; readonly files: Promise<readonly string[]> }>()

/** Folders without Git are walked, up to a limit; nothing there says which files are generated. */
function walk(root: string): string[] {
  const files: string[] = []
  const folders: (string | undefined)[] = [undefined]
  for (let index = 0; index < folders.length && index < MAX_FOLDERS; index++) {
    for (const entry of workbenchFiles(root, folders[index]).entries) (entry.kind === 'directory' ? folders : files).push(entry.path)
  }
  return files
}

async function list(root: string, repos: readonly string[]): Promise<readonly string[]> {
  if (repos.length === 0) return walk(root)
  const files = new Set<string>()
  for (const repo of repos) {
    const read = await readGit(join(root, repo), ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { maxBytes: LIST_BYTES, allowTruncated: true })
    const names = read.out.split('\0')
    // The last name is either empty or was cut off.
    names.pop()
    for (const name of names) files.add(repo ? `${repo}/${name}` : name)
  }
  return [...files].filter(workbenchPathAllowed)
}

/** Lower is better: the name itself, then its beginning, then anywhere in it, then the folders. */
function rank(path: string, words: readonly string[]): number | null {
  const lower = path.toLowerCase()
  if (!words.every(word => lower.includes(word))) return null
  const name = lower.slice(lower.lastIndexOf('/') + 1)
  const [first] = words
  return name === first || name.startsWith(`${first}.`) ? 0 : name.startsWith(first) ? 1 : name.includes(first) ? 2 : 3
}

/** Files of the workspace whose path holds every word. `repos` are its repositories, '' being the folder itself. */
export async function searchWorkbenchFiles(root: string, repos: readonly string[], query: string): Promise<readonly string[]> {
  let known = lists.get(root)
  if (!known || Date.now() - known.at > LIST_TTL_MS) {
    known = { at: Date.now(), files: list(root, repos) }
    lists.delete(root)
    lists.set(root, known)
    known.files.catch(() => { lists.delete(root) })
    if (lists.size > MAX_LISTS) lists.delete(lists.keys().next().value!)
  }
  const words = query.toLowerCase().replace(/\\/g, '/').split(/\s+/).filter(Boolean)
  const found = (await known.files).flatMap(path => {
    const at = rank(path, words)
    return at === null ? [] : [{ path, at }]
  }).sort((a, b) => a.at - b.at || a.path.length - b.path.length || a.path.localeCompare(b.path))
  const results: string[] = []
  // Git still lists a file that was just deleted.
  for (const { path } of found) {
    if (results.length === MAX_RESULTS) break
    if (existsSync(join(root, path))) results.push(path)
  }
  return results
}
