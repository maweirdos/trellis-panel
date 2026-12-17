import type { JSX } from 'react'
import { Box, Server } from 'lucide-react'
import { formatJenkinsBinding, jenkinsBindingSchema, jenkinsRepositorySchema, parseJenkinsBinding } from '@shared/jenkins-delivery'
import { DisclosureGrid, Segmented, SummaryDisclosure, Switch } from '../../ui'

export function jenkinsDraft(scope?: string) {
  const saved = scope ? parseJenkinsBinding(scope) : null
  return {
    repository: saved?.repository ?? '',
    job: saved?.job ?? '',
    mode: saved?.mode ?? 'build',
    environment: saved?.environment ?? '',
    receiptArtifact: saved?.receiptArtifact ?? '',
    trigger: !!saved?.shaParameter,
    shaParameter: saved?.shaParameter ?? '',
    branchParameter: saved?.branchParameter ?? '',
    commandParameter: saved?.commandParameter ?? '',
    environmentParameter: saved?.environmentParameter ?? '',
    parameters: Object.entries(saved?.parameters ?? {}).map(([key, value]) => `${key}=${value}`).join('\n'),
  }
}

type Draft = ReturnType<typeof jenkinsDraft>

export function jenkinsScope(draft: Draft): { scope?: string; error?: string } {
  const { trigger, parameters, shaParameter, environmentParameter, branchParameter, commandParameter, receiptArtifact, ...fields } = draft
  const repository = fields.repository.trim()
  const address = jenkinsRepositorySchema.safeParse(repository)
  if (repository && !address.success) return { error: address.error.issues[0].message }
  const entries: [string, string][] = []
  if (trigger) {
    for (const line of parameters.split('\n')) {
      if (!line.trim()) continue
      const index = line.indexOf('=')
      if (index < 1) return { error: '固定参数每行填写一组 名称=值。' }
      entries.push([line.slice(0, index).trim(), line.slice(index + 1)])
    }
    if (new Set(entries.map(([key]) => key)).size !== entries.length) return { error: '固定参数名称重复。' }
  }
  if (!repository || !fields.job.trim() || !fields.environment.trim() || (trigger && !shaParameter.trim())) return {}
  const result = jenkinsBindingSchema.safeParse({
    ...fields, repository, job: fields.job.trim(), environment: fields.environment.trim(),
    receiptArtifact: receiptArtifact.trim() || undefined,
    ...(trigger && {
      shaParameter: shaParameter.trim(), branchParameter: branchParameter.trim() || undefined,
      environmentParameter: environmentParameter.trim() || undefined,
      commandParameter: commandParameter.trim() || undefined,
      parameters: entries.length ? Object.fromEntries(entries) : undefined,
    }),
  })
  if (!result.success) {
    const field = result.error.issues[0].path[0]
    if (!field) return { error: '参数名称须唯一，最多 32 个。' }
    if (field === 'environment') return { error: '环境名仅支持文字、数字、点、下划线和短横线。' }
    if (field === 'job' || field === 'receiptArtifact') return { error: '作业和回执请填写相对路径。' }
    return { error: '请核对参数名和值，移除保留名称和敏感参数。' }
  }
  try {
    return { scope: formatJenkinsBinding(result.data) }
  } catch {
    return { error: '绑定配置超过 4000 字符，请精简参数。' }
  }
}

export function JenkinsBindingFields({ draft, onChange }: {
  draft: Draft
  onChange: (value: Draft) => void
}): JSX.Element {
  const field = (key: Exclude<keyof Draft, 'trigger' | 'mode' | 'parameters'>, label: string, placeholder: string, maxLength = 255) =>
    <label className="block min-w-0 space-y-1">
      <span className="my-item-title">{label}</span>
      <input className="my-input w-full" spellCheck={false} value={draft[key]} placeholder={placeholder}
        maxLength={maxLength} onChange={event => onChange({ ...draft, [key]: event.target.value })} />
    </label>
  return <div className="grid min-w-0 gap-3">
    {field('repository', 'Git 仓库', 'git.example.com/group/project', 1024)}
    <div className="grid grid-cols-2 gap-2">
      {field('job', '作业路径', 'team/service')}
      {field('environment', '目标环境', 'QA', 80)}
    </div>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="my-item-title">作业类型</span>
      <Segmented size="sm" value={draft.mode} ariaLabel="作业类型">
        {(['build', 'deploy'] as const).map(mode =>
          <button key={mode} type="button" className="my-segment my-segment-label" aria-pressed={draft.mode === mode}
            onClick={() => onChange({ ...draft, mode })}>
            {mode === 'build' ? <Box size={14} /> : <Server size={14} />}
            {mode === 'build' ? '仅构建' : '部署'}
          </button>)}
      </Segmented>
    </div>
    {field('receiptArtifact', '回执路径（选填）', '.release-reports/release-summary.json')}
    <div>
      <div className="flex items-center justify-between gap-2">
        <span className="my-item-title">允许从任务触发</span>
        <Switch checked={draft.trigger} label="允许从任务触发" onChange={trigger => onChange({ ...draft, trigger })} />
      </div>
      <DisclosureGrid open={draft.trigger} innerClassName="grid min-w-0 gap-3 pt-3">
        <div className="grid grid-cols-2 gap-2">
          {field('shaParameter', '提交参数名', 'GIT_SHA', 80)}
          {field('commandParameter', '追踪参数名（选填）', 'COMMAND_ID', 80)}
          {field('branchParameter', '分支参数名（选填）', 'BRANCH', 80)}
          {field('environmentParameter', '环境参数名（选填）', 'ENVIRONMENT', 80)}
        </div>
        <SummaryDisclosure summary="固定参数" defaultOpen={!!draft.parameters}>
          <label className="grid gap-1">
            <span className="my-item-description">每行一组公开参数，请勿填写凭据。</span>
            <textarea className="my-input my-scrollbar min-h-20 w-full resize-none" aria-label="固定参数"
              spellCheck={false} maxLength={4000} placeholder="NAME=value" value={draft.parameters}
              onChange={event => onChange({ ...draft, parameters: event.target.value })} />
          </label>
        </SummaryDisclosure>
      </DisclosureGrid>
    </div>
  </div>
}
