import { ExternalLink } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type JSX, type ReactNode } from 'react'
import { api as desktop } from '@/api'
import { Select } from '@/components/Select'
import { useIntegrationAction } from '@/my/pages/integrations/hooks'
import { Button, DisclosureGrid, Segmented, SummaryDisclosure, Switch, useRetainedValue } from '@/my/ui'
import {
  type FeishuApi,
  type FeishuBrand,
  type FeishuConnection,
  type FeishuInput,
  type FeishuOutput,
  feishuRequests,
} from '@shared/feishu-integration'
import { FeishuRegistrationDialog } from './authorization'
import { feishuConsoleUrl, FeishuDialog, FeishuError, FeishuSecretField } from './presentation'
import type { FeishuRegistrationController, RegistrationTarget } from './registration'

export interface FeishuModel {
  value: string
  label: string
  providerId: string
  modelId: string
}

export function modelChoice(providerId: string, modelId: string): string {
  return JSON.stringify([providerId, modelId])
}

function ModelField({ models, value, onChange, disabled, openModels }: {
  models: readonly FeishuModel[]
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  openModels: () => void
}): JSX.Element {
  const missing = !models.some((model) => model.value === value)
  return <div className="space-y-1">
    <p className="my-item-title">模型</p>
    {models.length ? <Select className="w-full" ariaLabel="模型" value={value} onChange={onChange} disabled={disabled}
      options={missing ? [{ value, label: value ? '原模型不可用' : '选择模型', disabled: true }, ...models] : [...models]} />
      : <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="my-item-description">暂无启用的模型</p>
        <Button size="sm" disabled={disabled} onClick={openModels}>配置模型</Button>
      </div>}
  </div>
}

export function OrganizationSetup({ api, available, registration, open, existing, onClose, onSaved, children }: {
  api: FeishuApi
  available: boolean
  registration: FeishuRegistrationController
  open: boolean
  existing?: FeishuConnection | null
  onClose: () => void
  onSaved: () => void
  children: ReactNode
}): JSX.Element {
  const form = useId()
  const secret = useRef<HTMLInputElement>(null)
  const [brand, setBrand] = useState<FeishuBrand>(existing?.brand ?? 'feishu')
  const [appId, setAppId] = useState('')
  const [hasSecret, setHasSecret] = useState(false)
  const [openError, setOpenError] = useState('')
  const [uncertain, setUncertain] = useState(false)
  const action = useIntegrationAction(`feishu-organization-setup:${existing?.id ?? 'new'}:${existing?.revision ?? 0}`)
  const retained = useRetainedValue(open ? { existing: existing ?? null } : null)
  const shownExisting = open ? (existing ?? null) : (retained?.existing ?? null)
  const effectiveBrand = shownExisting?.brand ?? brand
  const isUpdate = Boolean(shownExisting)
  const existingRevision = shownExisting?.revision ?? 0
  const existingAppId = shownExisting?.appId

  useEffect(() => {
    if (open) return
    if (secret.current) secret.current.value = ''
    setHasSecret(false)
    setOpenError('')
  }, [open])

  const target = useMemo<RegistrationTarget>(() => ({
    key: JSON.stringify(['organization', effectiveBrand, existingAppId ?? 'new', existingRevision]),
    begin: () => api.beginRegistration({
      expectedRoot: null,
      kind: 'organization',
      brand: effectiveBrand,
      name: shownExisting?.name || (effectiveBrand === 'lark' ? 'Crux Lark' : 'Crux 飞书'),
      ...(existingAppId ? { appId: existingAppId } : {})
    }),
    isConnected: async () => {
      const result = await api.snapshot({ expectedRoot: null })
      if (!result.ok) return result
      const org = result.data.organization
      if (!org) return { ok: true, data: false }
      return { ok: true, data: existingAppId ? org.appId === existingAppId && org.revision > existingRevision : true }
    },
    read: (attemptId) => api.registrationStatus({ expectedRoot: null, attemptId }),
    cancel: (attemptId) => api.cancelRegistration({ expectedRoot: null, attemptId }),
    discard: (attemptId) => api.cancelRegistration({ expectedRoot: null, attemptId, discardUnconfirmed: true })
  }), [api, effectiveBrand, shownExisting?.name, existingAppId, existingRevision])

  const appIdValid = feishuRequests.connectOrganization.shape.appId.safeParse(appId.trim()).success
  const appIdError = Boolean(appId.trim()) && !appIdValid
  const consoleUrl = feishuConsoleUrl(effectiveBrand)

  const saveManual = (event: FormEvent): void => {
    event.preventDefault()
    if (action.busy || uncertain || !available || !action.current()) return
    const credentials = feishuRequests.connectOrganization.safeParse({
      expectedRoot: null,
      appId: appId.trim(),
      appSecret: secret.current?.value.trim(),
      brand: effectiveBrand
    })
    if (!credentials.success) return
    void action.run(async () => {
      const result = await api.connectOrganization(credentials.data)
      if (action.current() && !result.ok && (result.code === 'E_UNKNOWN' || result.code === 'E_TIMEOUT')) {
        setUncertain(true)
      }
      return result
    }).then((result) => {
      if (!result || !action.current()) return
      if (secret.current) secret.current.value = ''
      setAppId('')
      setHasSecret(false)
      registration.cancel()
      registration.select(null, false)
      onSaved()
      onClose()
    })
  }

  const manualFallback = !isUpdate ? (
    <div className="border-t border-my-line pt-3">
      <SummaryDisclosure summary="手动填写企业应用凭据">
        <form id={form} onSubmit={saveManual} className="space-y-3 pt-1">
          <div className="flex items-center justify-end">
            <Button size="sm" variant="ghost" onClick={() => {
              setOpenError('')
              void desktop.openExternal(consoleUrl).catch(() => {
                if (action.current()) setOpenError(`无法打开浏览器，请访问 ${consoleUrl.replace('https://', '')}。`)
              })
            }}>
              打开开放平台<ExternalLink size={13} aria-hidden="true" />
            </Button>
          </div>
          <FeishuError title="无法打开开放平台" message={openError} />
          <label className="block space-y-1">
            <span className="my-item-title">App ID</span>
            <input
              className="my-input w-full"
              autoComplete="off"
              spellCheck={false}
              required
              maxLength={104}
              placeholder="cli_..."
              aria-invalid={appIdError || undefined}
              aria-describedby={appIdError ? `${form}-app-id-error` : undefined}
              value={appId}
              disabled={action.busy}
              onChange={(event) => setAppId(event.target.value)}
            />
          </label>
          <DisclosureGrid open={appIdError}>
            <p id={`${form}-app-id-error`} className="text-my-xs text-my-danger-text">
              {/* craft-ok: error 仅在 App ID 校验失败时显示可直接修正的格式 */}
              App ID 需以 cli_ 开头并包含 16 位十六进制字符。
            </p>
          </DisclosureGrid>
          <FeishuSecretField
            label="App Secret"
            inputRef={secret}
            disabled={action.busy}
            onHasValue={setHasSecret}
          />
          <div className="flex justify-end">
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={action.busy || uncertain || !available || !appIdValid || !hasSecret}
            >
              {action.busy ? '验证中…' : '验证并连接'}
            </Button>
          </div>
          <FeishuError
            title={uncertain ? '应用绑定结果待核对' : '连接组织应用失败'}
            message={action.error}
            actions={uncertain ? <Button size="sm" onClick={onSaved}>核对状态</Button> : undefined}
          />
        </form>
      </SummaryDisclosure>
    </div>
  ) : undefined

  return (
    <FeishuRegistrationDialog
      title={isUpdate ? '扫码更新应用权限' : '连接组织应用'}
      subtitle={shownExisting?.name}
      controller={registration}
      target={target}
      open={open}
      canStart={available && (!shownExisting || Boolean(existingAppId))}
      canRecover={available}
      onClose={() => { if (!action.busy) onClose() }}
      onConnected={onSaved}
      after={manualFallback}
    >
      {!isUpdate && (
        <div className="flex items-center justify-between gap-3">
          <span className="my-item-title">服务版本</span>
          <Segmented size="sm" value={effectiveBrand} ariaLabel="选择飞书或 Lark">
            {([
              { id: 'feishu', label: '飞书' },
              { id: 'lark', label: 'Lark' }
            ] as const).map((option) => (
              <button
                key={option.id}
                type="button"
                className="my-segment my-segment-label whitespace-nowrap"
                aria-pressed={effectiveBrand === option.id}
                disabled={action.busy}
                onClick={() => setBrand(option.id)}
              >
                {option.label}
              </button>
            ))}
          </Segmented>
        </div>
      )}
      {children}
    </FeishuRegistrationDialog>
  )
}

export function ConnectionSetup({ api, root, connection, available, models, defaultModel, openModels, onClose, onSaved }: {
  api: FeishuApi
  root: string | null
  connection: FeishuConnection
  available: boolean
  models: readonly FeishuModel[]
  defaultModel?: FeishuModel
  openModels: () => void
  onClose: () => void
  onSaved: () => void
}): JSX.Element {
  const form = useId()
  const [groups, setGroups] = useState(() => connection.allowedChatIds.join('\n'))
  const [enabled, setEnabled] = useState(connection.enabled)
  const [model, setModel] = useState(() => connection.providerId && connection.modelId
    ? modelChoice(connection.providerId, connection.modelId) : defaultModel?.value ?? '')
  const action = useIntegrationAction(`feishu-configure:${root}:${connection.id}:${connection.revision}`)
  const modelFields = models.find((item) => item.value === model)
  const groupIds = [...new Set(groups.split(/[\s,，]+/).filter(Boolean))]
  const groupsValid = feishuRequests.configure.shape.allowedChatIds.safeParse(groupIds).success
  const assistant = connection.kind === 'assistant'
  const missingGroup = enabled && assistant && !groupIds.length
  const groupsError = useRetainedValue(!groupsValid
    ? '最多 50 个以 oc_ 开头的群聊 ID。'
    : missingGroup ? '启用前至少添加一个群聊。' : null)
  const missingModel = enabled && assistant && !modelFields
  const valid = available && groupsValid && !missingGroup && !missingModel
  const close = (): void => { if (!action.busy) onClose() }
  const save = (event: FormEvent): void => {
    event.preventDefault()
    if (!valid || action.busy || !action.current()) return
    const input: FeishuInput<'configure'> = {
      expectedRoot: root, id: connection.id, revision: connection.revision, allowedChatIds: groupIds,
      selectedScopeKey: connection.scopeKey ?? undefined,
      enabled, ...(assistant && modelFields ? { providerId: modelFields.providerId, modelId: modelFields.modelId } : {})
    }
    void action.run(() => api.configure(input)).then((result) => {
      if (result && action.current()) { onSaved(); onClose() }
    })
  }
  return <FeishuDialog title={assistant ? '设置空间任务助手' : '设置 Agent 智能体'}
    subtitle={connection.name} onClose={close} footer={<>
      <Button onClick={close} disabled={action.busy}>取消</Button>
      <Button type="submit" aria-busy={action.busy} form={form} variant="primary" disabled={!valid || action.busy}><span className="min-w-[4em]">{action.busy ? '保存中…' : '保存'}</span></Button>
    </>}>
    <form id={form} onSubmit={save} className="space-y-4">
      {assistant && <ModelField models={models} value={model} onChange={setModel} disabled={action.busy} openModels={openModels} />}
      <label className="block space-y-1">
        <span className="my-item-title">允许接入的群聊 ID{assistant ? '' : '（可选）'}</span>
        <textarea className="my-input min-h-20 w-full" rows={3} value={groups} disabled={action.busy}
          maxLength={6200} spellCheck={false} placeholder="oc_..." aria-invalid={!groupsValid || missingGroup}
          aria-describedby={(!groupsValid || missingGroup) ? `${form}-groups-help` : undefined}
          onChange={(event) => setGroups(event.target.value)} />
      </label>
      <DisclosureGrid open={!groupsValid || missingGroup}>
        <p id={`${form}-groups-help`} className="text-my-xs text-my-danger-text">{groupsError}</p>
      </DisclosureGrid>
      <ChatPicker api={api} root={root} connection={connection} selected={groupIds} disabled={!available || action.busy || groupIds.length >= 50}
        onAdd={(id) => setGroups((current) => `${current.trim()}${current.trim() ? '\n' : ''}${id}`)} />
      <div className="flex items-center justify-between gap-3">
        <span className="my-item-title">启用消息接收</span>
        <Switch checked={enabled} onChange={setEnabled} label="启用消息接收" disabled={action.busy} />
      </div>
    </form>
    <FeishuError title="保存飞书设置失败" message={action.error} />
  </FeishuDialog>
}

function ChatPicker({ api, root, connection, selected, disabled, onAdd }: {
  api: FeishuApi
  root: string | null
  connection: FeishuConnection
  selected: readonly string[]
  disabled: boolean
  onAdd: (id: string) => void
}): JSX.Element {
  const [chats, setChats] = useState<FeishuOutput<'chats'> | null>(null)
  const [query, setQuery] = useState('')
  const action = useIntegrationAction(`feishu-chats:${root}:${connection.id}:${connection.revision}`)
  const filter = query.trim().normalize('NFKC').toLocaleLowerCase()
  const matches = chats?.filter((chat) => !selected.includes(chat.id) &&
    chat.name.normalize('NFKC').toLocaleLowerCase().includes(filter)) ?? []
  const names = new Map<string, number>()
  for (const chat of chats ?? []) names.set(chat.name, (names.get(chat.name) ?? 0) + 1)
  const list = (): void => {
    if (disabled || !action.current()) return
    void action.run(() => api.chats({
      expectedRoot: root, id: connection.id, revision: connection.revision, selectedScopeKey: connection.scopeKey ?? undefined
    })).then((result) => {
      if (result && action.current()) setChats(result)
    })
  }
  return <div className="space-y-2">
    {chats === null ? <Button size="sm" disabled={disabled || action.busy} onClick={list}>
      {action.busy ? '读取中…' : '从群列表添加'}
    </Button> : <>
      {chats.length > 0 && <>
        <input type="search" className="my-input w-full" aria-label="搜索群聊" placeholder="按群名搜索"
          value={query} onChange={(event) => setQuery(event.target.value)} disabled={disabled || action.busy} />
        <Select className="w-full" ariaLabel="添加群聊" value="" placeholder="选择群聊添加"
          disabled={disabled || !matches.length || action.busy}
          options={matches.map((chat) => ({
            value: chat.id, label: (names.get(chat.name) ?? 0) > 1 ? `${chat.name} · ${chat.id.slice(-8)}` : chat.name
          }))}
          onChange={(id) => { if (!disabled && action.current() && matches.some((chat) => chat.id === id)) onAdd(id) }} />
      </>}
      {!matches.length && <p role="status" className="my-item-description">
        {chats.length ? '无匹配群聊' : '暂无可选群聊'}
      </p>}
      <Button size="sm" variant="ghost" disabled={disabled || action.busy} onClick={list}>刷新群列表</Button>
    </>}
    {action.error && <FeishuError title="读取群列表失败" message={action.error} />}
  </div>
}
