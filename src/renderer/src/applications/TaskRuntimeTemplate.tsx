import { useRef, useState, type JSX } from 'react'
import { Check, ChevronRight, Download, FileUp, Share2 } from 'lucide-react'
import type { TaskRuntimeGroupPlan, TaskRuntimeTemplatePreview } from '@shared/task-runtime-group'
import type { DeliveryRules } from '@shared/task-release'
import { Select } from '../components/Select'
import { Button, ContentClamp, CopyMorphIcon, DisclosureGrid, LazyStage, SummaryDisclosure, Tooltip } from '../my/ui'
import { useCopyFeedback } from '../utils/use-copy-feedback'
import type { useTaskRuntimeGroup } from './useTaskRuntimeGroup'

type Preview = { revision: string; template: TaskRuntimeTemplatePreview; exported: boolean }

export function TaskRuntimeTemplate({ plan, disabled, perform, onAdopt, defaultOpen }: {
  plan: TaskRuntimeGroupPlan
  disabled: boolean
  perform: ReturnType<typeof useTaskRuntimeGroup>['perform']
  onAdopt: () => void
  defaultOpen?: boolean
}): JSX.Element {
  const [open, setOpen] = useState(!!defaultOpen)
  const [text, setText] = useState('')
  const [reading, setReading] = useState(false)
  const [rules, setRules] = useState<DeliveryRules>()
  const delivery = rules ?? plan.delivery ?? []
  const [result, setResult] = useState<Preview>()
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const fileInput = useRef<HTMLInputElement>(null)
  const { sessionId, revision, templateDigest } = plan
  const preview = result?.revision === revision ? result.template : undefined
  const { status, copy } = useCopyFeedback(preview?.digest)
  const locked = disabled || reading

  function configure(memberKey: string, mode: 'direct' | 'review' | 'optional', environment?: string): void {
    const next = delivery.filter(rule => rule.memberKey !== memberKey)
    if (mode !== 'optional') next.push({ memberKey, mode, environment: environment || undefined })
    setRules(next)
    setResult(undefined)
    setMessage('')
    setError('')
  }

  function edit(value: string): void {
    setText(value)
    setResult(undefined)
    setMessage('')
    setError('')
  }

  async function read(file: File): Promise<void> {
    edit('')
    if (file.size > 256 * 1024) {
      setError('模板超过 256 KiB，请减少模块。')
      return
    }
    setReading(true)
    try {
      edit(await file.text())
    } catch {
      setError('读取失败，请重新选择文件。')
    } finally {
      setReading(false)
    }
  }

  async function check(exported: boolean): Promise<void> {
    setError('')
    setMessage('')
    setResult(undefined)
    if (!exported && text.length > 256 * 1024) {
      setError('模板超过 256 KiB，请减少模块。')
      return
    }
    try {
      const response = await perform(exported ? { action: 'exportTemplate', sessionId, revision, delivery: delivery.length ? delivery : null } :
        { action: 'previewTemplate', sessionId, revision, text })
      if (!response.template) {
        setError('未收到模板内容，请重新读取。')
        return
      }
      setResult({ revision: response.revision, template: response.template, exported })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '读取模板失败。')
    }
  }

  async function adopt(): Promise<void> {
    if (!preview?.canAdopt || result?.exported || locked) return
    try {
      await perform({ sessionId, revision, action: 'adoptTemplate', digest: preview.digest, text: preview.text })
      setRules(undefined)
      edit('')
      setMessage('已在本机采纳模板')
      onAdopt()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '请重新预览模板。')
    }
  }

  function download(template: TaskRuntimeTemplatePreview): void {
    try {
      const url = URL.createObjectURL(new Blob([template.text], { type: 'application/json;charset=utf-8' }))
      const link = document.createElement('a')
      link.href = url
      link.download = `crux-runtime-${template.digest.slice(0, 8)}.json`
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch {
      setError('无法下载，请复制模板。')
    }
  }

  return <section className="te-group-template">
    <button type="button" aria-label="团队模板" aria-expanded={open} className="te-group-disclosure" onClick={() => setOpen(!open)}>
      <ChevronRight size={13} data-open={open} className="my-disclosure-chevron" />团队模板
      {templateDigest && <code title={templateDigest}>本次版本 {templateDigest.slice(0, 8)}</code>}
    </button>
    <DisclosureGrid mode="flow" open={open} animated={(preview?.changes.length ?? 0) <= 40}>
      <div className="grid min-w-0 gap-2 py-2">
        <div className="te-dev-bar">
          <input ref={fileInput} type="file" hidden accept=".json,application/json" aria-label="模板文件"
            onChange={event => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) void read(file)
            }} />
          <Button variant="ghost" size="sm" autoFocus={defaultOpen} disabled={locked} onClick={() => fileInput.current?.click()}><FileUp size={14} />导入文件</Button>
          {!!plan.nodes.length && <Button variant="ghost" size="sm" disabled={locked} onClick={() => void check(true)}><Share2 size={14} />分享模板</Button>}
        </div>
        <LazyStage layout="flow" revealKey={result?.exported ? 'share' : 'import'} contentClassName="grid min-w-0 gap-2">
          {preview && result?.exported ? <>
            <textarea className="my-input my-scrollbar w-full resize-none font-mono" readOnly aria-label="分享内容" rows={4} value={preview.text} />
            <div className="te-dev-bar">
              <Button size="sm" variant="ghost" onClick={() => setResult(undefined)}>返回</Button>
              <Button size="sm" variant="ghost" className="ml-auto" disabled={locked} onClick={() => download(preview)}><Download size={13} />下载 JSON</Button>
              <Button size="sm" variant="soft" disabled={locked || status === 'copying'} onClick={() => void copy(preview.text)}>
                <CopyMorphIcon copied={status === 'copied'} error={status === 'error'} size={14} />
                {status === 'copied' ? '已复制' : '复制模板'}
              </Button>
            </div>
            {status === 'error' && <p role="alert">复制失败，请手动复制上方内容。</p>}
          </> : <>
            {!!plan.nodes.length && <SummaryDisclosure summary="提测条件">
              <div className="grid min-w-0 gap-2">
                {[...new Set(plan.nodes.map(node => node.memberKey))].map(memberKey => {
                  const row = delivery.find(item => item.memberKey === memberKey)
                  const label = memberKey === '.' ? '主仓' : memberKey
                  return <div key={memberKey} className="te-dev-bar">
                    <span className="min-w-0 flex-1 truncate" title={label}>{label}</span>
                    <Select size="sm" ariaLabel={`${label} 提测条件`} disabled={locked} value={row?.mode ?? 'optional'}
                      options={[{ value: 'optional', label: '可选' }, { value: 'direct', label: '直接推送' }, { value: 'review', label: '平台审核' }]}
                      onChange={mode => configure(memberKey, mode, row?.environment)} />
                    {row && <Tooltip label="留空时允许在可访问的预览环境提测。" wrap>
                      <input className="my-input min-w-0 w-full" aria-label={`${label} 指定环境`} placeholder="环境（可选）"
                        value={row.environment ?? ''} maxLength={80} disabled={locked}
                        onChange={event => configure(memberKey, row.mode, event.target.value)} />
                    </Tooltip>}
                  </div>
                })}
              </div>
            </SummaryDisclosure>}
            <textarea className="my-input my-scrollbar w-full resize-none font-mono" rows={3} placeholder="模板 JSON"
              aria-label="团队模板内容" value={text} disabled={locked} onChange={event => edit(event.target.value)} />
            {preview && <div className="my-stream-reveal grid min-w-0 gap-1.5 break-all">
              <code title={preview.digest}>预览版本 {preview.digest.slice(0, 8)}</code>
              {!!preview.changes.length && <ContentClamp key={preview.digest} expandLabel="查看全部变更">
                <ul className="grid gap-1.5">{preview.changes.map((change, index) => <li key={index}>{change}</li>)}</ul>
              </ContentClamp>}
              {!preview.changes.length && <p>当前规则与模板一致</p>}
            </div>}
          </>}
        </LazyStage>
        {preview?.warnings.map((item, index) => <p key={index} className="te-group-warning">{item}</p>)}
        {result && !preview && <p role="status" className="text-my-warning-text">联调计划已变化，请重新预览。</p>}
        {message && <span className="my-work-done-flash inline-flex items-center gap-1" role="status"><Check size={13} />{message}</span>}
        {error && <p className="te-alert-inline break-all" role="alert">{error}</p>}
        {(!preview || !result?.exported) && <div className="flex justify-end gap-2">
          {preview?.canAdopt ? <Button size="sm" variant="soft" disabled={locked} onClick={() => void adopt()}>采纳到本机</Button>
            : <Button size="sm" variant="outline" disabled={locked || !text.trim()} onClick={() => void check(false)}>预览差异</Button>}
        </div>}
      </div>
    </DisclosureGrid>
  </section>
}
