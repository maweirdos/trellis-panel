import { ChevronDown, RefreshCw, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button, Dropdown, DropdownItem, Modal as WorkspaceModal } from '@workspace/controls/ui'

export function Modal({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  return (
    <WorkspaceModal open ariaLabel={title} placement="center" width={520} onClose={onClose}>
      <div className="tw-dialog">
        <header>
          <h2>{title}</h2>
          <button type="button" className="my-icon-control" aria-label="关闭" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="dialog-body my-scrollbar">{children}</div>
      </div>
    </WorkspaceModal>
  )
}

export function TeamSelect<T extends string | number>({
  label, value, options, onChange, placeholder, disabled = false
}: {
  label: string
  value: T
  options: readonly { value: T; label: string }[]
  onChange: (value: T) => void
  placeholder?: string
  disabled?: boolean
}) {
  const selected = options.find((item) => item.value === value)
  const unavailable = disabled || !options.length
  return (
    <Dropdown
      className="team-select"
      disabled={unavailable}
      trigger={({ open, toggle }) => (
        <button type="button" className="my-select-trigger" aria-label={label} aria-expanded={open}
          aria-haspopup="menu" disabled={unavailable} onClick={toggle}>
          <span className="truncate">{selected?.label ?? placeholder}</span>
          <ChevronDown size={14} className="my-select-chevron shrink-0" aria-hidden="true" />
        </button>
      )}
    >
      {(close) => options.map((item) => (
        <DropdownItem key={item.value} selected={item.value === value} onClick={() => {
          close()
          if (item.value !== value) onChange(item.value)
        }}>{item.label}</DropdownItem>
      ))}
    </Dropdown>
  )
}

export function Notice({ children }: { children: ReactNode }) { return <div className="notice" role="status">{children}</div> }
export function ErrorLine({ children }: { children: ReactNode }) { return children ? <p className="error" role="alert">{children}</p> : null }
export function Pager({ page }: { page: { loading: boolean; more: boolean; error: string; next: () => void; refresh: () => void } }) {
  return (
    <div className="pager">
      <ErrorLine>{page.error}</ErrorLine>
      {page.more && <Button size="sm" variant="outline" disabled={page.loading} aria-busy={page.loading} onClick={page.next}>加载更多</Button>}
      {page.error && <Button size="sm" variant="outline" disabled={page.loading} onClick={page.refresh}><RefreshCw size={14} />重新载入</Button>}
    </div>
  )
}
export const roleName = (role: string): string => ({ product: '产品', pm: '项目经理', developer: '开发', tester: '测试', admin: '管理员', owner: '所有者', member: '成员' })[role] ?? role
export { documentKindLabel as kindName } from '@workspace/team/document-labels'
export const visibilityName = (visibility: string): string => ({ personal: '仅自己', project: '工作区成员', team: '团队成员' })[visibility] ?? visibility
export const time = (value: number | null): string => value === null ? '尚无记录' : new Date(value).toLocaleString('zh-CN', { hour12: false })
