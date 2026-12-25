import { AlertCircle, Check, ExternalLink, LoaderCircle, RotateCw, X } from 'lucide-react'
import { useRef, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { Button, KnockIndicator, Tooltip } from '@/my/ui'
import { usePointerResize } from '@/utils/use-pointer-resize'
import { TerminalShellIcon } from './TerminalShellIcon'
import { TerminalViewport } from './TerminalViewport'
import { countPanes, type TerminalBranchNode, type TerminalSplitNode } from './split-tree'
import { useTerminalStore, type TerminalPaneModel, type TerminalTabModel } from './store'

function basenameOf(pathValue: string): string {
  const cleaned = pathValue.replace(/[\\/]+$/u, '')
  if (!cleaned) return ''
  const parts = cleaned.split(/[\\/]/u).filter(Boolean)
  return parts.at(-1) ?? cleaned
}

function PaneLeaf({
  tabId,
  pane,
  visible,
  focused,
  isMultiPane,
  onDimensions,
}: {
  readonly tabId: string
  readonly pane: TerminalPaneModel
  readonly visible: boolean
  readonly focused: boolean
  readonly isMultiPane: boolean
  readonly onDimensions?: (cols: number, rows: number) => void
}): JSX.Element {
  const focusPane = useTerminalStore((s) => s.focusPane)
  const closePane = useTerminalStore((s) => s.closePane)
  const restartPane = useTerminalStore((s) => s.restartPane)
  const openExternalTerminal = useTerminalStore((s) => s.openExternalTerminal)
  const profiles = useTerminalStore((s) => s.profiles)
  const activeComposerBridge = useTerminalStore((s) => s.activeComposerBridge)

  const dirName = basenameOf(pane.cwd)
  const microLabel = [pane.profileName, pane.label || dirName].filter(Boolean).join(' · ')
  const fallbackProfile = pane.errorKind !== 'bridge-missing'
    ? profiles.find((item) => item.id !== pane.profileId)
    : undefined
  const canOpenExternal = Boolean(
    (hasIpc && api.terminal && pane.cwd)
    || activeComposerBridge?.openExternalTerminal,
  )
  const nonZeroExit = pane.status === 'exited'
    && pane.exitCode !== null
    && pane.exitCode !== undefined
    && pane.exitCode !== 0

  return (
    <div
      className="my-terminal-pane"
      data-multi={isMultiPane ? 'true' : undefined}
      data-focused={focused ? 'true' : 'false'}
      onPointerDown={() => focusPane(tabId, pane.paneId)}
    >
      {isMultiPane && (
        <div className="my-terminal-pane-microbar">
          {pane.status === 'starting' ? (
            <LoaderCircle size={11} className="shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          ) : pane.status === 'error' || nonZeroExit ? (
            <AlertCircle size={11} className="shrink-0 text-my-danger-text" aria-hidden="true" />
          ) : pane.status === 'exited' ? (
            <Check size={11} className="shrink-0 text-my-success-text" aria-hidden="true" />
          ) : pane.busy ? (
            <KnockIndicator active tone="info" mode="online" />
          ) : (
            <TerminalShellIcon kind={pane.shellKind} name={pane.profileName} size={12} />
          )}
          <span className="my-terminal-pane-microbar-label" title={pane.cwd || microLabel}>
            {microLabel}
          </span>
          <Tooltip label="关闭窗格">
            <button
              type="button"
              className="my-terminal-pane-microbar-close"
              aria-label={`关闭窗格：${microLabel}`}
              onClick={(event) => {
                event.stopPropagation()
                void closePane(pane.paneId)
              }}
            >
              <X size={11} aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
      )}

      {pane.status === 'error' ? (
        <div className="my-terminal-pane-error">
          <div className="my-terminal-pane-error-card">
            <FeedbackNotice
              variant="card"
              tone="error"
              title="终端启动失败"
              description={pane.error || '无法启动终端进程，请检查本机环境或重试。'}
              diagnostic={pane.errorDetail}
              actions={(
                <>
                  <Button size="sm" variant="outline" onClick={() => void restartPane(pane.paneId)}>
                    <RotateCw size={13} aria-hidden="true" />
                    重试
                  </Button>
                  {canOpenExternal && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void openExternalTerminal(pane.cwd || undefined)}
                    >
                      <ExternalLink size={13} aria-hidden="true" />
                      在外部终端打开
                    </Button>
                  )}
                  {fallbackProfile && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void restartPane(pane.paneId, fallbackProfile.id)}
                    >
                      切换至 {fallbackProfile.name}
                    </Button>
                  )}
                </>
              )}
            />
          </div>
        </div>
      ) : (
        <>
          <div className="my-terminal-viewport-wrap">
            <TerminalViewport
              pane={pane}
              visible={visible}
              focused={focused}
              onFocus={() => focusPane(tabId, pane.paneId)}
              onDimensions={onDimensions}
            />
          </div>
          {pane.status === 'exited' && (
            <div
              role="status"
              className="my-terminal-pane-status-bar"
              data-tone={nonZeroExit ? 'danger' : undefined}
            >
              <span className="tabular-nums">
                {pane.exitCode !== null && pane.exitCode !== undefined
                  ? `退出码 ${pane.exitCode}`
                  : '进程已结束'}
              </span>
              <div className="ml-auto flex shrink-0 items-center gap-1.5">
                <Button size="sm" variant="ghost" onClick={() => void restartPane(pane.paneId)}>
                  <RotateCw size={12} aria-hidden="true" />
                  重启
                </Button>
                <Button size="sm" variant="ghost" onClick={() => void closePane(pane.paneId)}>
                  关闭
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}

function SplitBranch({
  tabId,
  node,
  panes,
  focusedPaneId,
  visible,
  isMultiPane,
  onDimensions,
}: {
  readonly tabId: string
  readonly node: TerminalBranchNode
  readonly panes: Readonly<Record<string, TerminalPaneModel>>
  readonly focusedPaneId: string
  readonly visible: boolean
  readonly isMultiPane: boolean
  readonly onDimensions?: (cols: number, rows: number) => void
}): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null)
  const setSplitRatio = useTerminalStore((s) => s.setSplitRatio)
  const isHorizontal = node.direction === 'horizontal'

  const { resizing, bindings } = usePointerResize({
    axis: isHorizontal ? 'x' : 'y',
    direction: 1,
    enabled: visible,
    owner: node.id,
    getValue: () => {
      const rect = containerRef.current?.getBoundingClientRect()
      const total = isHorizontal ? (rect?.width ?? 0) : (rect?.height ?? 0)
      return total > 0 ? total * node.ratio : 0
    },
    onChange: (nextPx) => {
      const rect = containerRef.current?.getBoundingClientRect()
      const total = isHorizontal ? (rect?.width ?? 0) : (rect?.height ?? 0)
      if (total > 0) setSplitRatio(tabId, node.id, nextPx / total)
    },
    onCancel: (initialPx) => {
      const rect = containerRef.current?.getBoundingClientRect()
      const total = isHorizontal ? (rect?.width ?? 0) : (rect?.height ?? 0)
      if (total > 0) setSplitRatio(tabId, node.id, initialPx / total)
    },
  })

  return (
    <div ref={containerRef} className="my-terminal-split-node" data-direction={node.direction}>
      <div className="my-terminal-split-branch" style={{ flexGrow: node.ratio, flexBasis: 0 }}>
        <SplitTreeNode
          tabId={tabId}
          node={node.first}
          panes={panes}
          focusedPaneId={focusedPaneId}
          visible={visible}
          isMultiPane={isMultiPane}
          onDimensions={onDimensions}
        />
      </div>
      <div className="my-terminal-split-gutter" data-direction={node.direction}>
        <div
          role="separator"
          aria-orientation={isHorizontal ? 'vertical' : 'horizontal'}
          aria-label="拖动调整窗格比例，双击均分"
          tabIndex={0}
          data-resizing={resizing ? 'true' : undefined}
          className="my-terminal-split-gutter-hit"
          onDoubleClick={() => setSplitRatio(tabId, node.id, 0.5)}
          onKeyDown={(event) => {
            const delta = isHorizontal
              ? (event.key === 'ArrowLeft' ? -0.04 : event.key === 'ArrowRight' ? 0.04 : 0)
              : (event.key === 'ArrowUp' ? -0.04 : event.key === 'ArrowDown' ? 0.04 : 0)
            if (delta !== 0) {
              event.preventDefault()
              setSplitRatio(tabId, node.id, node.ratio + delta)
            } else if (event.key === 'Enter' || event.key === '0') {
              event.preventDefault()
              setSplitRatio(tabId, node.id, 0.5)
            }
          }}
          {...bindings}
        />
      </div>
      <div className="my-terminal-split-branch" style={{ flexGrow: 1 - node.ratio, flexBasis: 0 }}>
        <SplitTreeNode
          tabId={tabId}
          node={node.second}
          panes={panes}
          focusedPaneId={focusedPaneId}
          visible={visible}
          isMultiPane={isMultiPane}
          onDimensions={onDimensions}
        />
      </div>
    </div>
  )
}

function SplitTreeNode({
  tabId,
  node,
  panes,
  focusedPaneId,
  visible,
  isMultiPane,
  onDimensions,
}: {
  readonly tabId: string
  readonly node: TerminalSplitNode
  readonly panes: Readonly<Record<string, TerminalPaneModel>>
  readonly focusedPaneId: string
  readonly visible: boolean
  readonly isMultiPane: boolean
  readonly onDimensions?: (cols: number, rows: number) => void
}): JSX.Element | null {
  if (node.kind === 'leaf') {
    const pane = panes[node.paneId]
    if (!pane) return null
    return (
      <PaneLeaf
        tabId={tabId}
        pane={pane}
        visible={visible}
        focused={node.paneId === focusedPaneId}
        isMultiPane={isMultiPane}
        onDimensions={onDimensions}
      />
    )
  }
  return (
    <SplitBranch
      tabId={tabId}
      node={node}
      panes={panes}
      focusedPaneId={focusedPaneId}
      visible={visible}
      isMultiPane={isMultiPane}
      onDimensions={onDimensions}
    />
  )
}

export interface TerminalPaneGroupProps {
  readonly tab: TerminalTabModel
  readonly visible: boolean
  readonly onDimensions?: (cols: number, rows: number) => void
}

export function TerminalPaneGroup({ tab, visible, onDimensions }: TerminalPaneGroupProps): JSX.Element {
  const panes = useTerminalStore((s) => s.panes)
  const isMultiPane = countPanes(tab.root) > 1
  return (
    <div role="tabpanel" hidden={!visible} className="my-terminal-tab-panel">
      <SplitTreeNode
        tabId={tab.id}
        node={tab.root}
        panes={panes}
        focusedPaneId={tab.focusedPaneId}
        visible={visible}
        isMultiPane={isMultiPane}
        onDimensions={onDimensions}
      />
    </div>
  )
}
