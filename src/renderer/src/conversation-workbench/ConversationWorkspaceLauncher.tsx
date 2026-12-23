import { useEffect, useRef, type JSX, type ReactNode } from 'react'

export interface WorkspacePanelOption {
  readonly id: string
  readonly label: string
  readonly icon: ReactNode
  readonly shortcut?: string
  readonly disabled?: boolean
  readonly onSelect: () => void
}

export interface ConversationWorkspaceLauncherProps {
  readonly options: readonly WorkspacePanelOption[]
}

/**
 * 右侧操作工作区「打开面板」启动器：
 * 面向可扩展多面板工作台（浏览器、终端、文件、差异、PR、关联项、侧聊等），
 * 仅在当前容器获得焦点时响应单键快捷键，不抢占对话输入框按键。
 */
export function ConversationWorkspaceLauncher({
  options,
}: ConversationWorkspaceLauncherProps): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const node = rootRef.current
    if (!node) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      const key = event.key.toUpperCase()
      const matched = options.find(item => !item.disabled && item.shortcut?.toUpperCase() === key)
      if (!matched) return
      event.preventDefault()
      event.stopPropagation()
      matched.onSelect()
    }
    node.addEventListener('keydown', onKeyDown)
    return () => node.removeEventListener('keydown', onKeyDown)
  }, [options])

  return (
    <div ref={rootRef} className="conversation-workspace-launcher" tabIndex={-1} aria-label="打开工作区面板">
      <div className="cwl-inner">
        <div className="cwl-heading">打开面板</div>
        <div className="cwl-list" role="menu" aria-label="可用工作区面板">
          {options.map(item => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className="cwl-item"
              disabled={item.disabled}
              onClick={item.onSelect}
            >
              <span className="cwl-item-icon" aria-hidden="true">{item.icon}</span>
              <span className="cwl-item-label">{item.label}</span>
              {item.shortcut && (
                <kbd className="cwl-kbd">{item.shortcut}</kbd>
              )}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
