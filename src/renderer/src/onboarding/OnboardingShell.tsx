import './onboarding-shell.css'
import { Copy, Minus, Square, X } from 'lucide-react'
import { useId, useLayoutEffect, useRef, type JSX, type ReactNode } from 'react'
import { api, hasIpc } from '@/api'
import { runWindowLeaveMotion, useWindowMotionState } from '@/my/motion'
import { Button } from '@/my/ui'

export interface OnboardingStepItem {
  id: string
  label: string
}

export interface OnboardingShellProps {
  steps: readonly OnboardingStepItem[]
  stepIndex: number
  onStepSelect?: (index: number) => void
  onSkip?: () => void
  skipDisabled?: boolean
  children: ReactNode
  stage: ReactNode
  footer: ReactNode
}

export function OnboardingShell({
  steps,
  stepIndex,
  onStepSelect,
  onSkip,
  skipDisabled = false,
  children,
  stage,
  footer
}: OnboardingShellProps): JSX.Element {
  const { maximized } = useWindowMotionState()
  const panelId = useId()
  const stepTrack = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const track = stepTrack.current
    if (track?.contains(document.activeElement)) {
      track.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus({ preventScroll: true })
    }
  }, [stepIndex])

  return (
    <div className="onboarding-shell">
      <div className={`onboarding-shell__topbar${hasIpc ? ' drag-region' : ''}`}>
        {hasIpc && (
          <div className="onboarding-shell__win-controls no-drag">
            <button
              type="button"
              className="onboarding-shell__win-btn"
              aria-label="最小化窗口"
              title="最小化窗口"
              onClick={() => runWindowLeaveMotion('minimize', () => api.windowMinimize())}
            >
              <Minus size={14} />
            </button>
            <button
              type="button"
              className="onboarding-shell__win-btn"
              aria-label={maximized ? '还原窗口' : '最大化窗口'}
              title={maximized ? '还原窗口' : '最大化窗口'}
              onClick={() => api.windowMaximize()}
            >
              {maximized ? <Copy size={12} className="-scale-x-100" /> : <Square size={12} />}
            </button>
            <button
              type="button"
              className="onboarding-shell__win-btn is-danger"
              aria-label="关闭窗口"
              title="关闭窗口"
              onClick={() => runWindowLeaveMotion('close', () => api.windowClose())}
            >
              <X size={15} />
            </button>
          </div>
        )}
      </div>

      <div className="onboarding-shell__grid">
        <section className="onboarding-shell__left" aria-label="首次使用引导">
          <header className="onboarding-shell__top">
            <div className="onboarding-shell__track">
              <div
                ref={stepTrack}
                className="onboarding-shell__bars"
                role="tablist"
                aria-label="引导步骤"
                onKeyDown={event => {
                  const next = {
                    ArrowLeft: (stepIndex + steps.length - 1) % steps.length,
                    ArrowRight: (stepIndex + 1) % steps.length,
                    Home: 0,
                    End: steps.length - 1
                  }[event.key]
                  if (next === undefined || skipDisabled) return
                  event.preventDefault()
                  onStepSelect?.(next)
                }}
              >
                {steps.map((item, index) => {
                  const active = index === stepIndex
                  const done = index < stepIndex
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      id={`${panelId}-${item.id}`}
                      aria-controls={panelId}
                      tabIndex={active ? 0 : -1}
                      aria-selected={active}
                      aria-label={`第 ${index + 1} 步：${item.label}`}
                      disabled={skipDisabled || !onStepSelect}
                      className={`onboarding-shell__bar${active ? ' is-active' : done ? ' is-done' : ''}`}
                      onClick={() => onStepSelect?.(index)}
                    />
                  )
                })}
              </div>
              <span className="onboarding-shell__step-meta">
                第 {stepIndex + 1} 步，共 {steps.length} 步
              </span>
            </div>
            {onSkip && (
              <Button variant="ghost" size="sm" disabled={skipDisabled} onClick={onSkip}>
                跳过
              </Button>
            )}
          </header>

          <div
            key={steps[stepIndex].id}
            id={panelId}
            role="tabpanel"
            aria-labelledby={`${panelId}-${steps[stepIndex].id}`}
            className="onboarding-shell__body my-scrollbar"
          >
            <div className="onboarding-shell__inner">{children}</div>
          </div>

          <footer className="onboarding-shell__footer">{footer}</footer>
        </section>

        <aside className="onboarding-shell__stage" aria-hidden="true">
          <div className="onboarding-shell__stage-canvas">{stage}</div>
          <svg
            className="onboarding-shell__horizon"
            viewBox="0 0 800 120"
            preserveAspectRatio="none"
          >
            <path d="M0 78 Q 220 26, 440 68 T 800 54 L 800 120 L 0 120 Z" fill="currentColor" />
          </svg>
        </aside>
      </div>
    </div>
  )
}
