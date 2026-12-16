import { useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { Check, ChevronRight, Copy } from 'lucide-react'
import { clsx } from 'clsx'
import { BrandErrorMark, Button, DisclosureGrid, Modal, sanitizeErrorDiagnostic, type ErrorStateTone } from '../my/ui'
import { useCopyFeedback } from '../utils/use-copy-feedback'

/**
 * 命令式对话框（Promise API）。
 * Electron 渲染进程不支持 window.prompt/confirm/alert（规范 electron-browser-api-restrictions.md），
 * 所有确认/输入流程统一走这里；<DialogHost /> 必须在 App 中挂载一次，否则调用会永久挂起。
 */

export interface ConfirmDialogOptions {
  title: string
  message?: string
  confirmText?: string
  danger?: boolean
}

export interface PromptDialogOptions {
  title: string
  label?: string
  placeholder?: string
  defaultValue?: string
  multiline?: boolean
  /** 返回错误文案则阻止提交并展示，返回 null 表示通过 */
  validator?: (value: string) => string | null
}

export interface ErrorDialogOptions {
  title: string
  message?: string
  badge?: string
  diagnostic?: string
  tone?: ErrorStateTone
  retryText?: string
  closeText?: string
}

interface ConfirmRequest {
  kind: 'confirm'
  id: number
  opts: ConfirmDialogOptions
  settle: (confirmed: boolean) => void
}

interface PromptRequest {
  kind: 'prompt'
  id: number
  opts: PromptDialogOptions
  settle: (value: string | null) => void
}

interface ErrorRequest {
  kind: 'error'
  id: number
  opts: ErrorDialogOptions
  settle: (action: 'retry' | 'close') => void
}

type DialogRequest = (ConfirmRequest | PromptRequest | ErrorRequest) & { releaseAbort?: () => void }

// 模块级请求队列：任意页面命令式发起，DialogHost 单点渲染当前请求，其余排队等待
let seq = 0
let current: DialogRequest | null = null
const queue: DialogRequest[] = []
const listeners = new Set<() => void>()

const notify = (): void => {
  for (const l of listeners) l()
}

const promote = (): void => {
  current = queue.shift() ?? null
  notify()
}

const enqueue = (req: DialogRequest, signal?: AbortSignal): void => {
  if (signal?.aborted) { settleCancel(req); return }
  if (signal) {
    const abort = (): void => {
      if (current === req) cancelIfCurrent(req)
      else {
        const index = queue.indexOf(req)
        if (index >= 0) { queue.splice(index, 1); settleCancel(req) }
      }
    }
    signal.addEventListener('abort', abort, { once: true })
    req.releaseAbort = () => signal.removeEventListener('abort', abort)
  }
  queue.push(req)
  if (!current) promote()
}

/** 取消语义：confirm → false，prompt → null，error → 'close' */
function settleCancel(r: DialogRequest): void {
  r.releaseAbort?.()
  if (r.kind === 'confirm') r.settle(false)
  else if (r.kind === 'prompt') r.settle(null)
  else r.settle('close')
}

/**
 * 结算并弹出下一个，但仅当 req 仍是当前对话框。
 * 防止重复触发（快速双击确认 / 按住 Esc 的 key repeat）用旧闭包二次 promote，
 * 把队列中下一个请求跳过、导致其 Promise 永久悬挂。
 */
function settleIfCurrent(req: DialogRequest, value: boolean | string | null): void {
  if (current !== req) return
  req.releaseAbort?.()
  if (req.kind === 'confirm') req.settle(Boolean(value))
  else if (req.kind === 'prompt') req.settle(typeof value === 'string' ? value : null)
  else req.settle(value === 'retry' ? 'retry' : 'close')
  promote()
}

function cancelIfCurrent(r: DialogRequest): void {
  if (current !== r) return
  settleCancel(r)
  promote()
}

export function confirmDialog(opts: ConfirmDialogOptions, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    seq += 1
    enqueue({ kind: 'confirm', id: seq, opts, settle: resolve }, signal)
  })
}

export function promptDialog(opts: PromptDialogOptions): Promise<string | null> {
  return new Promise((resolve) => {
    seq += 1
    enqueue({ kind: 'prompt', id: seq, opts, settle: resolve })
  })
}

/** 全局品牌 Logo 命令式错误弹窗：支持可折叠诊断详情与「重试 / 知道了」语义返回。 */
export function errorDialog(opts: ErrorDialogOptions, signal?: AbortSignal): Promise<'retry' | 'close'> {
  return new Promise((resolve) => {
    seq += 1
    enqueue({ kind: 'error', id: seq, opts, settle: resolve }, signal)
  })
}

/** 全局对话框宿主：在 App 顶层挂载一次即可 */
export function DialogHost(): JSX.Element | null {
  const [req, setReq] = useState<DialogRequest | null>(current)
  const lastReqRef = useRef<DialogRequest | null>(null)
  if (req) lastReqRef.current = req
  const displayReq = req ?? lastReqRef.current

  useEffect(() => {
    const sync = (): void => setReq(current)
    listeners.add(sync)
    // 挂载前可能已有请求入队，先同步一次
    sync()
    return () => {
      listeners.delete(sync)
      // 卸载（如 HMR 重载）时结算全部未决请求，调用方拿到取消值而非永久悬挂
      if (current) {
        settleCancel(current)
        current = null
      }
      for (const r of queue.splice(0)) settleCancel(r)
    }
  }, [])

  if (!displayReq) return null

  const cancel = (): void => {
    if (req) cancelIfCurrent(req)
  }

  return (
    // A successor needs its own Modal registration: Escape consumes the old layer.
    <Modal key={displayReq.id} open={Boolean(req)} onClose={cancel} width={displayReq.kind === 'error' ? 430 : 420} ariaLabel={displayReq.opts.title} placement="center">
      {displayReq.kind === 'error' ? (
        <ErrorDialogPanel key={displayReq.id} req={displayReq} onClose={cancel} />
      ) : (
        <div className="my-scrollbar max-h-[var(--my-modal-max-height)] overflow-y-auto p-5">
          {displayReq.kind === 'confirm' ? <ConfirmPanel key={displayReq.id} req={displayReq} onCancel={cancel} /> : <PromptPanel key={displayReq.id} req={displayReq} onCancel={cancel} />}
        </div>
      )}
    </Modal>
  )
}

function ErrorDialogPanel({ req, onClose }: { req: ErrorRequest; onClose: () => void }): JSX.Element {
  const { title, message, badge, diagnostic, tone = 'error', retryText, closeText = '知道了' } = req.opts
  const [expanded, setExpanded] = useState(false)
  const cleanDiagnostic = diagnostic?.trim() ? sanitizeErrorDiagnostic(diagnostic.trim()) : undefined
  const copy = useCopyFeedback(cleanDiagnostic ?? '')

  return (
    <div className="my-error-dialog my-scrollbar max-h-[var(--my-modal-max-height)] overflow-y-auto" data-tone={tone}>
      <div className="my-error-dialog-hero">
        <div className="my-error-state-aura" aria-hidden="true">
          <span className="my-error-state-ripple" />
          <div className="my-error-state-pedestal is-dialog">
            <BrandErrorMark size={42} tone={tone} variant="logo" />
          </div>
        </div>
        <div className="my-error-state-head is-centered">
          <h2 className="my-error-dialog-title">{title}</h2>
          {badge && <span className="my-error-state-badge">{badge}</span>}
        </div>
        {message && <p className="my-error-dialog-desc">{message}</p>}
      </div>

      {cleanDiagnostic && (
        <div className="my-error-dialog-diag">
          <button
            type="button"
            className="my-error-dialog-diag-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            <ChevronRight
              size={12}
              className={clsx('my-error-state-chevron', expanded && 'is-open')}
              aria-hidden="true"
            />
            <span>{expanded ? '收起技术详情' : '查看技术详情'}</span>
          </button>
          <DisclosureGrid open={expanded}>
            <div className="my-error-diagnostic-box mt-2">
              <div className="my-error-diagnostic-head">
                <span className="my-error-diagnostic-label">诊断详情</span>
                <button
                  type="button"
                  className="my-error-copy-btn"
                  disabled={copy.status === 'copying'}
                  onClick={() => void copy.copy(cleanDiagnostic)}
                >
                  {copy.status === 'copied' ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  <span>{copy.status === 'copied' ? '已复制' : '复制'}</span>
                </button>
              </div>
              <pre className="my-error-diagnostic-pre my-scrollbar" tabIndex={expanded ? 0 : -1}>
                {cleanDiagnostic}
              </pre>
            </div>
          </DisclosureGrid>
        </div>
      )}

      <div className="my-error-dialog-footer">
        <Button variant={retryText ? 'outline' : 'soft'} autoFocus={!retryText} onClick={onClose}>
          {closeText}
        </Button>
        {retryText && (
          <Button autoFocus variant="primary" onClick={() => settleIfCurrent(req, 'retry')}>
            {retryText}
          </Button>
        )}
      </div>
    </div>
  )
}

function ConfirmPanel({ req, onCancel }: { req: ConfirmRequest; onCancel: () => void }): JSX.Element {
  const { title, message, confirmText, danger } = req.opts
  return (
    <>
      <div className="my-text-balance text-my-md font-medium text-my-primary">{title}</div>
      {message && <div className="mt-2 whitespace-pre-line text-my-xs leading-5 text-my-secondary">{message}</div>}
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="outline" autoFocus={danger} onClick={onCancel}>
          取消
        </Button>
        <Button
          autoFocus={!danger}
          variant={danger ? 'danger' : 'primary'}
          onClick={() => settleIfCurrent(req, true)}
        >
          {confirmText ?? '确定'}
        </Button>
      </div>
    </>
  )
}

function PromptPanel({ req, onCancel }: { req: PromptRequest; onCancel: () => void }): JSX.Element {
  const { title, label, placeholder, defaultValue, multiline } = req.opts
  const [value, setValue] = useState(defaultValue ?? '')
  const [error, setError] = useState<string | null>(null)
  const fieldId = `dialog-prompt-${req.id}`
  const errorId = `${fieldId}-error`

  const submit = (): void => {
    const v = value.trim()
    // 与原生输入框的取消语义对齐：空输入不产生结果，只能取消
    if (!v) return
    const err = req.opts.validator?.(v) ?? null
    if (err) {
      setError(err)
      return
    }
    settleIfCurrent(req, v)
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229 || e.key !== 'Enter') return
    // 多行模式下 Enter 换行，Ctrl/Cmd+Enter 提交
    if (multiline && !e.ctrlKey && !e.metaKey) return
    e.preventDefault()
    e.stopPropagation()
    submit()
  }

  return (
    <>
      <div className="my-text-balance text-my-md font-medium text-my-primary">{title}</div>
      {label && <label htmlFor={fieldId} className="my-item-title mt-3 mb-1.5 block">{label}</label>}
      {multiline ? (
        <textarea
          autoFocus
          id={fieldId}
          aria-label={label ? undefined : title}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? errorId : undefined}
          value={value}
          onChange={(e) => { setValue(e.target.value); setError(null) }}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          rows={4}
          className="my-input resize-y"
        />
      ) : (
        <input
          autoFocus
          id={fieldId}
          aria-label={label ? undefined : title}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? errorId : undefined}
          value={value}
          onChange={(e) => {
            setValue(e.target.value)
            if (error) setError(null)
          }}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          className="my-input"
        />
      )}
      {error && <div id={errorId} role="alert" className="mt-1.5 text-my-xs text-my-danger-text">{error}</div>}
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="outline" onClick={onCancel}>
          取消
        </Button>
        <Button variant="primary" onClick={submit} disabled={!value.trim()}>
          确定
        </Button>
      </div>
    </>
  )
}
