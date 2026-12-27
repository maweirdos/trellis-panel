import { clsx } from 'clsx'
import { ArrowDownLeft, ArrowUpRight, Check, ChevronRight, Folder, FolderOpen, GitBranch, Tag } from 'lucide-react'
import { useMemo, useState, type JSX } from 'react'
import { DisclosureGrid } from '@/my/ui'

export interface BranchTreeLeaf {
  id: string
  /** Display name split by `/` to form hierarchical folders (e.g. `origin/chore/sync-lint-config`). */
  path: string
  kind: 'branch' | 'remote' | 'tag'
  current?: boolean
  disabled?: boolean
  upstream?: string | null
  ahead?: number
  behind?: number
  trailing?: string
  title?: string
  secondaryAction?: {
    label: string
    title?: string
    onClick: () => void
  }
}

export interface BranchTreeSection {
  id: string
  label: string
  items: readonly BranchTreeLeaf[]
  defaultOpen?: boolean
  /** Auto-expand the first single child folder (e.g. `origin` under `远程`) like IntelliJ IDEA. */
  autoExpandSingleRootFolder?: boolean
}

type TreeFolderNode = {
  kind: 'folder'
  key: string
  name: string
  children: TreeNode[]
  leafCount: number
  rowCount: number
}

type TreeLeafNode = {
  kind: 'leaf'
  key: string
  name: string
  item: BranchTreeLeaf
}

type TreeNode = TreeFolderNode | TreeLeafNode

const PRIORITY_NAMES = new Set(['main', 'master', 'develop', 'dev', 'test'])

function formatTrackCount(count: number): string {
  return count > 99 ? '99+' : `${count}`
}

function compareLeaves(a: TreeLeafNode, b: TreeLeafNode): number {
  if (a.item.current && !b.item.current) return -1
  if (!a.item.current && b.item.current) return 1
  const aPrio = PRIORITY_NAMES.has(a.name.toLowerCase()) ? 0 : 1
  const bPrio = PRIORITY_NAMES.has(b.name.toLowerCase()) ? 0 : 1
  if (aPrio !== bPrio) return aPrio - bPrio
  return a.name.localeCompare(b.name)
}

function buildSlashTree(sectionId: string, items: readonly BranchTreeLeaf[]) {
  interface MutableFolder {
    name: string
    key: string
    folders: Map<string, MutableFolder>
    leaves: TreeLeafNode[]
  }

  const root: MutableFolder = { name: '', key: sectionId, folders: new Map(), leaves: [] }

  for (const item of items) {
    const segments = item.path.split('/').filter(Boolean)
    if (segments.length <= 1) {
      root.leaves.push({ kind: 'leaf', key: `${sectionId}:leaf:${item.id}`, name: segments[0] ?? item.path, item })
      continue
    }
    let cursor = root
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]
      const nextKey = `${cursor.key}/${seg}`
      let folder = cursor.folders.get(seg)
      if (!folder) {
        folder = { name: seg, key: nextKey, folders: new Map(), leaves: [] }
        cursor.folders.set(seg, folder)
      }
      cursor = folder
    }
    const leafName = segments[segments.length - 1]
    cursor.leaves.push({ kind: 'leaf', key: `${sectionId}:leaf:${item.id}`, name: leafName, item })
  }

  function finalize(folder: MutableFolder): { nodes: TreeNode[]; count: number; rows: number } {
    const sortedLeaves = [...folder.leaves].sort(compareLeaves)
    const sortedFolderNames = [...folder.folders.keys()].sort((a, b) => a.localeCompare(b))
    const folderNodes: TreeFolderNode[] = []
    let count = sortedLeaves.length
    let rows = sortedLeaves.length
    for (const name of sortedFolderNames) {
      const child = folder.folders.get(name)!
      const sub = finalize(child)
      count += sub.count
      rows += sub.rows + 1
      folderNodes.push({
        kind: 'folder',
        key: child.key,
        name: child.name,
        children: sub.nodes,
        leafCount: sub.count,
        rowCount: sub.rows
      })
    }
    return { nodes: [...sortedLeaves, ...folderNodes], count, rows }
  }

  return finalize(root)
}

function collectAncestorFolderKeys(sectionId: string, path: string): string[] {
  const segments = path.split('/').filter(Boolean)
  const keys: string[] = []
  let cursor = sectionId
  for (let i = 0; i < segments.length - 1; i++) {
    cursor = `${cursor}/${segments[i]}`
    keys.push(cursor)
  }
  return keys
}

export interface BranchTreeProps {
  sections: readonly BranchTreeSection[]
  selectedId: string | null
  searchActive: boolean
  onSelect: (id: string, action: BranchTreeLeaf['secondaryAction']) => void
}

/**
 * IntelliJ IDEA-style collapsible slash-directory branch tree.
 * Groups branches like `maweirdos/honsky-2123`, `origin/chore/sync-lint-config` into expandable folders,
 * with ahead/behind tracking counts (`↗ 5` / `↙ 2`), upstream hints, and optional inline actions (`签出`).
 */
export function BranchTree({
  sections,
  selectedId,
  searchActive,
  onSelect
}: BranchTreeProps): JSX.Element {
  const built = useMemo(
    () =>
      sections
        .filter((s) => s.items.length > 0)
        .map((section) => ({
          section,
          ...buildSlashTree(section.id, section.items)
        })),
    [sections]
  )

  const defaultExpanded = useMemo(() => {
    const set = new Set<string>()
    for (const { section, nodes } of built) {
      const containsSelected = selectedId !== null && section.items.some((item) => item.id === selectedId)
      if (section.defaultOpen || containsSelected) {
        set.add(`sec:${section.id}`)
      }
      if (section.autoExpandSingleRootFolder) {
        const onlyFolders = nodes.filter((n): n is TreeFolderNode => n.kind === 'folder')
        if (onlyFolders.length === 1) {
          set.add(onlyFolders[0].key)
        }
      }
      for (const item of section.items) {
        if (item.current || item.id === selectedId) {
          for (const key of collectAncestorFolderKeys(section.id, item.path)) {
            set.add(key)
          }
        }
      }
    }
    return set
  }, [built, selectedId])

  const [toggled, setToggled] = useState<Record<string, boolean>>({})

  const isExpanded = (key: string): boolean => {
    if (searchActive) return true
    if (key in toggled) return toggled[key]
    return defaultExpanded.has(key)
  }

  const toggleNode = (key: string): void => {
    setToggled((prev) => ({
      ...prev,
      [key]: !(key in prev ? prev[key] : defaultExpanded.has(key))
    }))
  }

  const tree = { isExpanded, toggleNode, selectedId, onSelect, searchActive }

  return (
    <div className="my-git-tree-root">
      {built.map(({ section, nodes, rows }, index) => {
        const secKey = `sec:${section.id}`
        const open = isExpanded(secKey)
        return (
          <div key={section.id} className={clsx('my-git-tree-section', index > 0 && 'has-divider')}>
            <button
              type="button"
              className="my-menu-item my-git-tree-section-head"
              aria-expanded={open}
              disabled={searchActive}
              onClick={() => toggleNode(secKey)}
            >
              <ChevronRight className="my-git-tree-chevron" size={11} aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-left">{section.label}</span>
              <span className="shrink-0 text-my-2xs text-my-tertiary tabular-nums">{section.items.length}</span>
            </button>
            <DisclosureGrid mode="flow" open={open} animated={!searchActive && rows <= 40}>
              <BranchRows nodes={nodes} depth={1} tree={tree} />
            </DisclosureGrid>
          </div>
        )
      })}
    </div>
  )
}

// Defer descendants until DisclosureGrid mounts the group, including during exit.
function BranchRows({ nodes, depth, tree }: {
  nodes: readonly TreeNode[]
  depth: number
  tree: Pick<BranchTreeProps, 'selectedId' | 'onSelect' | 'searchActive'> & {
    isExpanded: (key: string) => boolean
    toggleNode: (key: string) => void
  }
}): JSX.Element {
  const { isExpanded, toggleNode, selectedId, onSelect, searchActive } = tree
  return (
    <div className="my-git-tree-children">
      {nodes.map((node) => {
        if (node.kind === 'folder') {
          const open = isExpanded(node.key)
          return (
            <div key={node.key} className="my-git-tree-branch">
              <button
                type="button"
                className="my-menu-item my-git-tree-row"
                disabled={searchActive}
                style={{ paddingLeft: `${8 + depth * 14}px` }}
                aria-expanded={open}
                onClick={() => toggleNode(node.key)}
              >
                <ChevronRight className="my-git-tree-chevron" size={12} aria-hidden="true" />
                {open ? (
                  <FolderOpen size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                ) : (
                  <Folder size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                )}
                <span className="min-w-0 flex-1 truncate">{node.name}</span>
                <span className="shrink-0 text-my-2xs text-my-tertiary tabular-nums">{node.leafCount}</span>
              </button>
              <DisclosureGrid mode="flow" open={open} animated={!searchActive && node.rowCount <= 40}>
                <BranchRows nodes={node.children} depth={depth + 1} tree={tree} />
              </DisclosureGrid>
            </div>
          )
        }

        const { item } = node
        const selected = selectedId === item.id
        const hasTrack = Boolean(item.ahead || item.behind)
        return (
          <div
            key={node.key}
            className="my-git-tree-leaf-shell"
          >
            <button
              type="button"
              className="my-menu-item my-git-tree-leaf-hit"
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              disabled={item.disabled}
              aria-pressed={selected}
              title={item.title ?? (item.upstream ? `${item.path} → ${item.upstream}` : item.path)}
              onClick={() => onSelect(item.id, undefined)}
            >
              <span className="my-git-tree-chevron" aria-hidden="true" />
              {item.kind === 'tag' ? (
                <Tag size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
              ) : (
                <GitBranch
                  size={13}
                  className={clsx('shrink-0', item.current ? 'text-my-primary' : 'text-my-icon-secondary')}
                  aria-hidden="true"
                />
              )}
              <span className={clsx('min-w-0 truncate', (selected || item.current) && 'text-my-primary')}>
                {node.name}
              </span>
              {hasTrack && (
                <span className="my-git-track-badges tabular-nums">
                  {Boolean(item.ahead) && (
                    <span className="my-git-track-ahead" title={`领先远端 ${item.ahead} 个提交`}>
                      <ArrowUpRight size={10} aria-hidden="true" />
                      {formatTrackCount(item.ahead!)}
                    </span>
                  )}
                  {Boolean(item.behind) && (
                    <span className="my-git-track-behind" title={`落后远端 ${item.behind} 个提交`}>
                      <ArrowDownLeft size={10} aria-hidden="true" />
                      {formatTrackCount(item.behind!)}
                    </span>
                  )}
                </span>
              )}
              <span className="my-git-tree-leaf-tail">
                {item.upstream && !item.trailing && (
                  <span className="my-git-tree-upstream truncate font-mono">{item.upstream}</span>
                )}
                {item.trailing && <span className="shrink-0 text-my-2xs text-my-tertiary">{item.trailing}</span>}
                {selected && <Check size={12} className="shrink-0 text-my-primary" aria-hidden="true" />}
              </span>
            </button>
            {item.secondaryAction && (
              <button
                type="button"
                className="my-git-tree-inline-action"
                title={item.secondaryAction.title ?? item.secondaryAction.label}
                aria-label={item.secondaryAction.title ?? item.secondaryAction.label}
                onClick={() => onSelect(item.id, item.secondaryAction)}
              >
                {item.secondaryAction.label}
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}
