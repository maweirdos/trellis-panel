import type { JSX } from 'react'
import { Check, ChevronLeft } from 'lucide-react'
import { cleanModelDisplayName } from '@shared/model-selection'
import { getToolBrand } from '@shared/tool-brands'
import { DropdownDivider } from '../my/ui'
import type { ComposerModel } from './useComposerSend'
import { fanoutModelKey, MAX_FANOUT_MODELS } from './useMultipleModelSend'
import './conversation-enhancements.css'

const INSTANCE_LABELS: Readonly<Record<string, string>> = {
  claudeAgent: 'Claude Code',
  acp: 'ACP',
}

function resolveInstanceLabel(instanceId: string): string {
  return INSTANCE_LABELS[instanceId] ?? getToolBrand(instanceId)?.label ?? instanceId
}

export interface ComposerMultiModelConfig {
  readonly models: readonly ComposerModel[]
  readonly selectedModels: readonly ComposerModel[]
  readonly disabled: boolean
  readonly onToggleModel: (model: ComposerModel) => void
  readonly onClear: () => void
}

export interface ComposerMultiModelViewProps extends ComposerMultiModelConfig {
  readonly onBack: () => void
}

export function ComposerMultiModelView({
  models,
  selectedModels,
  disabled,
  onToggleModel,
  onClear,
  onBack,
}: ComposerMultiModelViewProps): JSX.Element {
  const selectedKeys = new Set(selectedModels.map((model) => fanoutModelKey(model)))
  const count = selectedModels.length

  return (
    <div className="conversation-add-subview">
      <div className="conversation-add-subview-header">
        <button
          type="button"
          className="my-icon-control conversation-add-subview-icon-btn"
          aria-label="返回主菜单"
          title="返回"
          onClick={onBack}
        >
          <ChevronLeft size={14} aria-hidden="true" />
        </button>
        <span className="my-menu-header flex-1 truncate">
          模型对比
          <span className="ml-1.5 text-my-2xs font-normal text-my-tertiary tabular-nums">
            {count}/{MAX_FANOUT_MODELS}
          </span>
        </span>
        {count > 0 && (
          <button
            type="button"
            className="conversation-add-subview-action"
            disabled={disabled}
            onClick={onClear}
          >
            清空
          </button>
        )}
      </div>
      <p className="conversation-add-subview-hint">
        勾选 2–{MAX_FANOUT_MODELS} 个模型，发送时并行创建对比会话
      </p>
      <DropdownDivider />
      <div className="conversation-compare-list my-scrollbar" role="group" aria-label="对比模型选择">
        {models.map((model) => {
          const key = fanoutModelKey(model)
          const checked = selectedKeys.has(key)
          const limitReached = disabled || (!checked && count >= MAX_FANOUT_MODELS)
          const label = cleanModelDisplayName(model.displayName, model.instanceId) || model.displayName
          const sourceLabel = resolveInstanceLabel(model.instanceId)
          return (
            <button
              key={key}
              type="button"
              role="menuitemcheckbox"
              aria-checked={checked}
              data-selected={checked || undefined}
              disabled={limitReached}
              className="my-menu-item"
              onClick={() => onToggleModel(model)}
            >
              <span className="conversation-fanout-check" data-checked={checked ? 'true' : undefined} aria-hidden="true">
                {checked && <Check size={11} strokeWidth={2.25} />}
              </span>
              <span className="min-w-0 flex-1 truncate">{label}</span>
              <span className="shrink-0 text-my-2xs text-my-tertiary">{sourceLabel}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
