import { Component, type ReactNode } from 'react'
import { ErrorState } from '../my/ui'
import { readStoredUiFontSize } from '../my/appearance'
import { StartupContentCommit } from '../daemon/StartupContext'

/**
 * App 级渲染崩溃兜底：任何子树抛错时显示全局品牌 Logo 错误页/卡片（含脱敏诊断 + 重试/重载），
 * 不再白屏。起因：旧 preload 会话里调用今日新增的 API 时同步抛错，
 * React 整树卸载呈白屏，用户无从得知原因。
 */

interface Props {
  children: ReactNode
  compact?: boolean
}

interface State {
  error: Error | null
  moduleLoadFailed: boolean
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, moduleLoadFailed: false }

  static getDerivedStateFromError(cause: unknown): State {
    const error = cause instanceof Error ? cause : new Error(String(cause))
    return { error, moduleLoadFailed: isModuleLoadFailure(error) }
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }): void {
    // 崩溃细节进控制台，卡片给用户可复制摘要
    console.error('[ErrorBoundary] 渲染崩溃:', error, info?.componentStack)
  }

  render(): ReactNode {
    if (this.state.error) {
      const diagnostic = this.state.error.stack ?? `${this.state.error.name}: ${this.state.error.message}`
      return (
        <div data-my-font-size={this.props.compact ? readStoredUiFontSize() ?? 'standard' : undefined} className={this.props.compact ? 'my-root h-full overflow-auto bg-my-canvas p-4' : 'grid h-full min-h-0 overflow-auto place-items-center bg-my-canvas p-8'}>
          <StartupContentCommit />
          <div className="w-full max-w-xl">
            <ErrorState
              layout={this.props.compact ? 'card' : 'page'}
              badge={this.state.moduleLoadFailed ? '模块加载中断' : '页面渲染异常'}
              title="页面暂时无法显示"
              description={this.state.moduleLoadFailed
                ? '页面模块没有成功加载，重新加载应用即可恢复。'
                : '当前页面渲染意外中断，可尝试重新渲染或重载应用。'}
              diagnostic={diagnostic}
              primaryAction={this.state.moduleLoadFailed
                ? { label: '重载应用', onClick: () => window.location.reload() }
                : { label: '重试页面', onClick: () => this.setState({ error: null, moduleLoadFailed: false }) }}
              secondaryAction={this.state.moduleLoadFailed
                ? undefined
                : { label: '重载应用', onClick: () => window.location.reload() }}
            />
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

function isModuleLoadFailure(error: Error): boolean {
  return error.name === 'PageModuleLoadError'
    || /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(error.message)
    || error instanceof SyntaxError && /does not provide an export named/i.test(error.message)
}
