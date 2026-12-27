import { ChevronDown } from 'lucide-react'
import type { JSX } from 'react'
import { Dropdown, DropdownItem } from '@/my/ui'
import type { ProjectWorkbenchRepo } from '@shared/conversation/project-workbench'

/** The repository on show; a menu only when there is another one to go to. */
export function RepoPicker({ paths, repos, current, nameOf, onPick }: {
  readonly paths: readonly string[]
  /** What waits in each, once it was read. */
  readonly repos: readonly ProjectWorkbenchRepo[] | null
  readonly current: string
  readonly nameOf: (path: string) => string
  readonly onPick: (path: string) => void
}): JSX.Element {
  const name = nameOf(current)
  if (paths.length < 2) return <strong className="cwr-repo truncate" title={name}>{name}</strong>
  return (
    <Dropdown
      className="min-w-0" width={272}
      trigger={({ open, toggle }) => (
        <button type="button" className="cwr-pick" aria-label={`仓库 ${name}`} aria-expanded={open} onClick={toggle}><strong className="truncate" title={name}>{name}</strong><ChevronDown size={12} aria-hidden="true" /></button>
      )}
    >
      {close => paths.map(path => {
        const repo = repos?.find(item => item.path === path)
        const waiting = repo?.changed ? `${repo.changed} 个文件` : repo?.unpushed ? `${repo.unpushed} 个待推送` : undefined
        return <DropdownItem key={path} selected={path === current} trailing={waiting && <span className="tabular-nums">{waiting}</span>} onClick={() => { close(); onPick(path) }}>{nameOf(path)}</DropdownItem>
      })}
    </Dropdown>
  )
}
