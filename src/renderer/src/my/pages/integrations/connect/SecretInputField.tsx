import { Eye, EyeOff } from 'lucide-react'
import { useState, type ClipboardEvent, type JSX, type KeyboardEvent, type ReactNode } from 'react'
import { Checkbox } from '@/my/ui'

export interface SecretInputFieldProps {
  id: string
  label: string
  required?: boolean
  value: string
  placeholder?: string
  disabled?: boolean
  hasStoredSecret?: boolean
  clearChecked?: boolean
  trailing?: ReactNode
  onChange: (value: string) => void
  onToggleClear?: (checked: boolean) => void
  onPasteToken?: (value: string) => void
}

/** Secret input with explicit reveal button, focused-only Alt peek, and race-free paste-to-verify. */
export function SecretInputField({
  id,
  label,
  required,
  value,
  placeholder,
  disabled,
  hasStoredSecret,
  clearChecked,
  trailing,
  onChange,
  onToggleClear,
  onPasteToken
}: SecretInputFieldProps): JSX.Element {
  const [revealed, setRevealed] = useState(false)
  const [altHeld, setAltHeld] = useState(false)

  const isPeeking = revealed || altHeld

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Alt') setAltHeld(true)
  }

  const handleKeyUp = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Alt') setAltHeld(false)
  }

  const handlePaste = (event: ClipboardEvent<HTMLInputElement>): void => {
    if (!onPasteToken || disabled) return
    const pasted = event.clipboardData.getData('text').trim()
    if (pasted.length < 8 || /\s/.test(pasted)) return
    const target = event.currentTarget
    const replacesAll = target.value.length === 0
      || (target.selectionStart === 0 && target.selectionEnd === target.value.length)
    if (!replacesAll) return
    // Prevent native insertion so synchronous onChange cannot race with and cancel the paste auto-verify timer.
    event.preventDefault()
    onChange(pasted)
    onPasteToken(pasted)
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="my-item-title block" htmlFor={id}>
          {label}
          {required && <span className="ml-1 text-my-tertiary" aria-hidden="true">*</span>}
        </label>
        {trailing}
      </div>
      <div className="relative">
        <input
          id={id}
          className="my-input w-full pr-10 font-mono"
          type={isPeeking ? 'text' : 'password'}
          aria-required={required}
          autoComplete="new-password"
          spellCheck={false}
          disabled={disabled}
          value={value}
          placeholder={hasStoredSecret && !clearChecked ? '已保存，留空保留' : placeholder}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onBlur={() => setAltHeld(false)}
          onPaste={handlePaste}
        />
        <button
          type="button"
          disabled={disabled}
          aria-label={isPeeking ? `隐藏${label}` : `显示${label}`}
          aria-pressed={revealed}
          onClick={() => setRevealed((prev) => !prev)}
          className="my-icon-control absolute inset-y-0 right-1 my-auto text-my-tertiary hover:text-my-primary"
        >
          {isPeeking ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
        </button>
      </div>
      {hasStoredSecret && onToggleClear && (
        <label className="flex items-center gap-2 text-my-xs text-my-secondary">
          <Checkbox checked={Boolean(clearChecked)} onChange={onToggleClear} />
          <span>清除已保存凭证</span>
        </label>
      )}
    </div>
  )
}
