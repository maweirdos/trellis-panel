import { useEffect, useState, type JSX } from 'react'
import type { CustomModelPricingEntry, CustomModelPricingInput } from '../../../../../shared/model-usage'
import { Button, Modal } from '../../../my/ui'

export interface UsageModelPriceModalProps {
  readonly open: boolean
  readonly editing: CustomModelPricingEntry | null
  readonly suggestedModels: readonly string[]
  readonly initialModel?: string
  readonly saving: boolean
  readonly onClose: () => void
  readonly onSave: (input: CustomModelPricingInput) => Promise<void>
}

export function UsageModelPriceModal({
  open,
  editing,
  suggestedModels,
  initialModel,
  saving,
  onClose,
  onSave,
}: UsageModelPriceModalProps): JSX.Element {
  const [model, setModel] = useState('')
  const [inputPrice, setInputPrice] = useState('')
  const [outputPrice, setOutputPrice] = useState('')
  const [cacheReadPrice, setCacheReadPrice] = useState('')
  const [cacheWritePrice, setCacheWritePrice] = useState('')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    if (editing) {
      setModel(editing.model)
      setInputPrice(String(editing.inputPerMillion))
      setOutputPrice(String(editing.outputPerMillion))
      setCacheReadPrice(String(editing.cachedInputPerMillion))
      setCacheWritePrice(String(editing.cacheWritePerMillion))
    } else {
      setModel(initialModel ?? '')
      setInputPrice('')
      setOutputPrice('')
      setCacheReadPrice('')
      setCacheWritePrice('')
    }
    setError(null)
  }, [open, editing, initialModel])

  const handleSubmit = async (): Promise<void> => {
    const trimmedModel = model.trim()
    if (!trimmedModel) {
      setError('请填写模型名称或模型 ID。')
      return
    }
    const parsedIn = Number(inputPrice)
    const parsedOut = Number(outputPrice)
    if (!inputPrice.trim() || !Number.isFinite(parsedIn) || parsedIn < 0 || parsedIn > 5000) {
      setError('请填写有效的输入单价（0 ~ 5000 美元 / 百万 Token）。')
      return
    }
    if (!outputPrice.trim() || !Number.isFinite(parsedOut) || parsedOut < 0 || parsedOut > 5000) {
      setError('请填写有效的输出单价（0 ~ 5000 美元 / 百万 Token）。')
      return
    }
    let parsedCacheRead: number | undefined
    if (cacheReadPrice.trim()) {
      const val = Number(cacheReadPrice)
      if (!Number.isFinite(val) || val < 0 || val > 5000) {
        setError('缓存读取单价需在 0 ~ 5000 之间。')
        return
      }
      parsedCacheRead = val
    }
    let parsedCacheWrite: number | undefined
    if (cacheWritePrice.trim()) {
      const val = Number(cacheWritePrice)
      if (!Number.isFinite(val) || val < 0 || val > 5000) {
        setError('缓存写入单价需在 0 ~ 5000 之间。')
        return
      }
      parsedCacheWrite = val
    }
    setError(null)
    await onSave({
      model: trimmedModel,
      inputPerMillion: parsedIn,
      outputPerMillion: parsedOut,
      ...(parsedCacheRead !== undefined ? { cachedInputPerMillion: parsedCacheRead } : {}),
      ...(parsedCacheWrite !== undefined ? { cacheWritePerMillion: parsedCacheWrite } : {}),
    })
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      width={448}
      placement="center"
      ariaLabel={editing ? '编辑自定义模型单价' : '添加自定义模型单价'}
    >
      <div className="my-scrollbar max-h-[var(--my-modal-max-height)] overflow-y-auto p-5">
        <div className="mb-4">
          <h2 className="text-my-md font-medium text-my-primary">
            {editing ? '编辑自定义模型单价' : '添加自定义模型单价'}
          </h2>
          <p className="mt-1 text-my-xs text-my-tertiary">
            自定义单价优先于自动定价目录，保存后立即重算历史估算费用，无需重建索引。
          </p>
        </div>

        <div className="flex flex-col gap-3.5">
          <div>
            <label htmlFor="usage-custom-price-model" className="my-item-title mb-1.5 block">
              模型名称 / ID
            </label>
            <input
              id="usage-custom-price-model"
              type="text"
              autoFocus={!editing}
              disabled={Boolean(editing)}
              value={model}
              onChange={(e) => { setModel(e.target.value); setError(null) }}
              placeholder="例如 gpt-6.3-astra 或 my-custom-model"
              className="my-input"
            />
            {!editing && suggestedModels.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <span className="text-my-2xs text-my-tertiary">未定价模型快填：</span>
                {suggestedModels.slice(0, 6).map((item) => (
                  <button
                    key={item}
                    type="button"
                    className="usage-price-suggest-chip"
                    onClick={() => { setModel(item); setError(null) }}
                  >
                    {item}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="usage-custom-price-in" className="my-item-title mb-1.5 block">
                输入单价（$/1M）
              </label>
              <input
                id="usage-custom-price-in"
                type="number"
                min="0"
                step="any"
                autoFocus={Boolean(editing)}
                value={inputPrice}
                onChange={(e) => { setInputPrice(e.target.value); setError(null) }}
                placeholder="例如 2.5"
                className="my-input tabular-nums"
              />
            </div>

            <div>
              <label htmlFor="usage-custom-price-out" className="my-item-title mb-1.5 block">
                输出单价（$/1M）
              </label>
              <input
                id="usage-custom-price-out"
                type="number"
                min="0"
                step="any"
                value={outputPrice}
                onChange={(e) => { setOutputPrice(e.target.value); setError(null) }}
                placeholder="例如 15"
                className="my-input tabular-nums"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="usage-custom-price-cr" className="my-item-title mb-1.5 block">
                缓存读取（$/1M，选填）
              </label>
              <input
                id="usage-custom-price-cr"
                type="number"
                min="0"
                step="any"
                value={cacheReadPrice}
                onChange={(e) => { setCacheReadPrice(e.target.value); setError(null) }}
                placeholder="留空默认输入的 10%"
                className="my-input tabular-nums"
              />
            </div>

            <div>
              <label htmlFor="usage-custom-price-cw" className="my-item-title mb-1.5 block">
                缓存写入（$/1M，选填）
              </label>
              <input
                id="usage-custom-price-cw"
                type="number"
                min="0"
                step="any"
                value={cacheWritePrice}
                onChange={(e) => { setCacheWritePrice(e.target.value); setError(null) }}
                placeholder="留空默认等于输入"
                className="my-input tabular-nums"
              />
            </div>
          </div>

          {error && (
            <p role="alert" className="text-my-xs text-my-danger-text">
              {error}
            </p>
          )}
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <Button variant="outline" disabled={saving} onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" disabled={saving} onClick={() => void handleSubmit()}>
            {saving ? '保存中…' : '保存单价'}
          </Button>
        </div>
      </div>
    </Modal>
  )
}
