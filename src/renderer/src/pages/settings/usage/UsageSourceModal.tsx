import { useEffect, useState, type JSX } from 'react'
import { CheckCircle2, XCircle } from 'lucide-react'
import type {
  CustomUsageSourceInput,
  CustomUsageSourceKind,
  CustomUsageSourceProjection,
  ProviderQuotaSnapshot,
} from '../../../../../shared/model-usage'
import { Select } from '../../../components/Select'
import { Button, Modal, Switch } from '../../../my/ui'
import { CUSTOM_SOURCE_KIND_META, formatCurrencyAmount } from './format'

export interface UsageSourceModalProps {
  readonly open: boolean
  readonly editing: CustomUsageSourceProjection | null
  readonly saving: boolean
  readonly testing: boolean
  readonly onClose: () => void
  readonly onSave: (input: CustomUsageSourceInput) => Promise<void>
  readonly onTest: (input: CustomUsageSourceInput) => Promise<ProviderQuotaSnapshot | null>
}

const KIND_OPTIONS: ReadonlyArray<{ readonly value: CustomUsageSourceKind; readonly label: string }> = [
  { value: 'new-api', label: CUSTOM_SOURCE_KIND_META['new-api'].label },
  { value: 'one-api', label: CUSTOM_SOURCE_KIND_META['one-api'].label },
  { value: 'openai-billing', label: CUSTOM_SOURCE_KIND_META['openai-billing'].label },
  { value: 'openai-admin', label: CUSTOM_SOURCE_KIND_META['openai-admin'].label },
  { value: 'anthropic-admin', label: CUSTOM_SOURCE_KIND_META['anthropic-admin'].label },
]

export function UsageSourceModal({
  open,
  editing,
  saving,
  testing,
  onClose,
  onSave,
  onTest,
}: UsageSourceModalProps): JSX.Element {
  const [kind, setKind] = useState<CustomUsageSourceKind>('new-api')
  const [name, setName] = useState('')
  const [baseUrl, setBaseUrl] = useState(CUSTOM_SOURCE_KIND_META['new-api'].defaultBaseUrl)
  const [apiKey, setApiKey] = useState('')
  const [userId, setUserId] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [testResult, setTestResult] = useState<ProviderQuotaSnapshot | null>(null)
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    if (editing) {
      setKind(editing.kind)
      setName(editing.name)
      setBaseUrl(editing.baseUrl)
      setApiKey('')
      setUserId(editing.userId ?? '')
      setEnabled(editing.enabled)
    } else {
      setKind('new-api')
      setName('')
      setBaseUrl(CUSTOM_SOURCE_KIND_META['new-api'].defaultBaseUrl)
      setApiKey('')
      setUserId('')
      setEnabled(true)
    }
    setTestResult(null)
    setFormError(null)
  }, [open, editing])

  const meta = CUSTOM_SOURCE_KIND_META[kind]

  const buildPayload = (): CustomUsageSourceInput | null => {
    if (!name.trim()) {
      setFormError('请填写数据源名称。')
      return null
    }
    if (!baseUrl.trim()) {
      setFormError('请填写接口地址。')
      return null
    }
    if (!apiKey.trim() && !(editing?.hasSecret)) {
      setFormError('请填写访问密钥或令牌。')
      return null
    }
    setFormError(null)
    return {
      ...(editing ? { id: editing.id } : {}),
      name: name.trim(),
      kind,
      baseUrl: baseUrl.trim(),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      keepExistingSecret: Boolean(editing?.hasSecret && !apiKey.trim()),
      ...(meta.needsUserId && userId.trim() ? { userId: userId.trim() } : {}),
      enabled,
    }
  }

  const handleKindChange = (nextKind: CustomUsageSourceKind): void => {
    setKind(nextKind)
    setTestResult(null)
    if (!editing && (!baseUrl.trim() || Object.values(CUSTOM_SOURCE_KIND_META).some((m) => m.defaultBaseUrl === baseUrl.trim()))) {
      setBaseUrl(CUSTOM_SOURCE_KIND_META[nextKind].defaultBaseUrl)
    }
  }

  const handleTest = async (): Promise<void> => {
    const payload = buildPayload()
    if (!payload) return
    setTestResult(null)
    const snapshot = await onTest(payload)
    if (snapshot) setTestResult(snapshot)
  }

  const handleSave = async (): Promise<void> => {
    const payload = buildPayload()
    if (!payload) return
    await onSave(payload)
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      width={500}
      ariaLabel={editing ? '编辑用量数据提供方' : '添加用量数据提供方'}
    >
      <div className="flex flex-col gap-4 p-5">
        <div>
          <h2 className="text-my-lg font-medium text-my-primary">
            {editing ? '编辑用量数据提供方' : '添加中转站 / 官方用量数据源'}
          </h2>
          <p className="my-item-description mt-1">
            密钥通过系统原生凭据保护加密存储在本地，仅在你查看或刷新余额时向所填地址发起只读查询。
          </p>
        </div>

        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="usage-source-kind" className="text-my-xs font-medium text-my-secondary">提供方类型</label>
            <Select
              id="usage-source-kind"
              value={kind}
              options={[...KIND_OPTIONS]}
              onChange={(val) => handleKindChange(val)}
            />
            <p className="my-item-description">{meta.hint}</p>
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="usage-source-name" className="text-my-xs font-medium text-my-secondary">显示名称</label>
            <input
              id="usage-source-name"
              className="my-input"
              placeholder="例如：个人 New-API 中转站"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="usage-source-url" className="text-my-xs font-medium text-my-secondary">接口地址</label>
            <input
              id="usage-source-url"
              className="my-input font-mono"
              placeholder={meta.defaultBaseUrl}
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="usage-source-key" className="text-my-xs font-medium text-my-secondary">{meta.secretLabel}</label>
            <input
              id="usage-source-key"
              type="password"
              autoComplete="off"
              className="my-input font-mono"
              placeholder={editing?.hasSecret ? `已保存（${editing.secretPreview ?? '••••'}），留空则保持不变` : meta.secretPlaceholder}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </div>

          {meta.needsUserId && (
            <div className="flex flex-col gap-1.5">
              <label htmlFor="usage-source-userid" className="text-my-xs font-medium text-my-secondary">
                用户 ID（可选，New-Api-User）
              </label>
              <input
                id="usage-source-userid"
                className="my-input font-mono"
                placeholder="使用系统访问令牌时填写，如 1024；使用 sk- 密钥可留空"
                value={userId}
                onChange={(e) => setUserId(e.target.value)}
              />
            </div>
          )}

          <div className="flex items-center justify-between pt-1">
            <span className="my-item-title">启用此数据源</span>
            <Switch label="启用此数据源" checked={enabled} onChange={setEnabled} />
          </div>
        </div>

        {formError && (
          <p role="alert" className="text-my-xs text-my-danger-text">{formError}</p>
        )}

        {testResult && (
          <div className="rounded-my-base border border-my-line bg-my-surface-1 p-3 text-my-xs">
            <div className="flex items-center gap-2 font-medium text-my-primary">
              {testResult.status === 'available' || testResult.status === 'partial' ? (
                <CheckCircle2 size={14} className="text-my-success" aria-hidden="true" />
              ) : (
                <XCircle size={14} className="text-my-danger-text" aria-hidden="true" />
              )}
              <span>
                {testResult.status === 'available' || testResult.status === 'partial'
                  ? '连接测试通过'
                  : '连接测试失败'}
              </span>
            </div>
            {testResult.credits && (
              <p className="mt-1 tabular-nums text-my-secondary">
                {testResult.credits.remaining !== null
                  ? `剩余额度：${formatCurrencyAmount(testResult.credits.remaining, testResult.credits.currency)}`
                  : testResult.credits.used !== null
                    ? `已消耗：${formatCurrencyAmount(testResult.credits.used, testResult.credits.currency)}`
                    : '未返回数值'}
              </p>
            )}
            {testResult.message && (
              <p className="mt-1 text-my-tertiary">{testResult.message}</p>
            )}
          </div>
        )}

        <div className="flex items-center justify-between gap-2 border-t border-my-line pt-3">
          <Button size="sm" variant="outline" disabled={testing || saving} onClick={() => void handleTest()}>
            {testing ? '测试中…' : '测试连接'}
          </Button>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="ghost" disabled={saving} onClick={onClose}>取消</Button>
            <Button size="sm" variant="primary" disabled={saving || testing} onClick={() => void handleSave()}>
              {saving ? '保存中…' : '保存'}
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  )
}
