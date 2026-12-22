// 新建工作项弹窗：项目下拉 + 名称（回车提交）+ 优先级 + 描述；创建后关闭并打开 peek。
// 创建合同：普通创建固定生成 planning 状态的 task.json（任务生命周期收归工作流），
// 不提供状态选择，避免“创建即改状态”的假通道。
import { ChevronDown, Loader2, X } from 'lucide-react'
import { useEffect, useRef, useState, type JSX } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { WorkspaceMark, PriorityIcon } from '@/my/icons'
import { useMy } from '@/my/store'
import type { Priority } from '@/my/types'
import { Button, DisclosureGrid, Dropdown, DropdownItem, Modal, Tooltip } from '@/my/ui'

const PRIORITIES: Priority[] = ['urgent', 'high', 'medium', 'low', 'none']
const PRIORITY_LABELS: Record<Priority, string> = {
  urgent: '紧急',
  high: '高',
  medium: '中',
  low: '低',
  none: '无'
}

/** 属性触发框（弹窗内） */
const BOX =
  'flex h-8 w-full min-w-0 items-center gap-1.5 rounded-my-base border border-my-line bg-my-layer-2 px-2 text-my-sm text-my-secondary transition-colors duration-fast hover:border-my-line-strong'

function CreateIssueForm(): JSX.Element {
  const { data, createIssue, setCreateIssueOpen, openIssue } = useMy(
    useShallow((s) => ({
      data: s.data,
      createIssue: s.createIssue,
      setCreateIssueOpen: s.setCreateIssueOpen,
      openIssue: s.openIssue
    }))
  )
  const defaultProject = data.projects[0]
  const [name, setName] = useState('')
  const [priority, setPriority] = useState<Priority>('none')
  const [description, setDescription] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const flightRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const submit = async (): Promise<void> => {
    const n = name.trim()
    if (!n || flightRef.current) return
    flightRef.current = true
    setSubmitting(true)
    setErrorText(null)
    try {
      const id = await createIssue({ name: n, priority, description: description.trim() })
      if (!mountedRef.current) return
      if (!id) {
        setErrorText('创建工作项失败，请重试。')
        return
      }
      setCreateIssueOpen(false)
      openIssue(id)
    } catch (cause) {
      if (mountedRef.current) {
        setErrorText(cause instanceof Error && cause.message ? cause.message : '创建工作项失败，请重试。')
      }
    } finally {
      flightRef.current = false
      if (mountedRef.current) setSubmitting(false)
    }
  }

  const submitButton = (
    <Button
      variant="primary"
      disabled={submitting || !name.trim()}
      aria-busy={submitting || undefined}
      onClick={() => void submit()}
    >
      {submitting && <Loader2 size={13} className="motion-safe:animate-spin" aria-hidden="true" />}
      {submitting ? '创建中…' : '创建'}
    </Button>
  )

  return (
    <div className="flex flex-col">
      {/* 标题行 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-my-line px-6 pt-5 pb-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-my-md font-medium text-my-primary">新建工作项</span>
          {defaultProject && (
            <span className="my-chip inline-flex items-center gap-1.5 bg-my-layer-1 text-my-secondary">
              <WorkspaceMark color={defaultProject.color} letter={defaultProject.icon} size={13} />
              <span className="max-w-[160px] truncate">{defaultProject.name}</span>
            </span>
          )}
        </div>
        <Tooltip label="关闭">
          <button
            type="button"
            aria-label="关闭新建工作项弹窗"
            onClick={() => setCreateIssueOpen(false)}
            className="my-icon-control"
          >
            <X size={15} />
          </button>
        </Tooltip>
      </div>
      {/* 表单 */}
      <div className="px-6">
        <DisclosureGrid mode="flow" open={Boolean(errorText)} innerClassName="pt-3">
          <p role="alert" className="text-my-xs text-my-danger-text">{errorText}</p>
        </DisclosureGrid>
      </div>
      <div className="flex flex-col gap-3 px-6 py-4">
        <div>
          <div className="my-item-title mb-1">名称</div>
          <input
            autoFocus
            disabled={submitting}
            value={name}
            onChange={(e) => {
              setName(e.target.value)
              if (errorText) setErrorText(null)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && !submitting) {
                e.preventDefault()
                void submit()
              }
            }}
            placeholder="工作项名称"
            className="my-input"
          />
        </div>
        <div>
          <div className="my-item-title mb-1">优先级</div>
          <Dropdown
            width={180}
            disabled={submitting}
            trigger={({ toggle }) => (
              <button type="button" disabled={submitting} onClick={toggle} className={BOX}>
                <PriorityIcon priority={priority} size={13} />
                <span className="min-w-0 flex-1 truncate text-left">{PRIORITY_LABELS[priority]}</span>
                <ChevronDown size={12} className="shrink-0 text-my-icon-tertiary" />
              </button>
            )}
          >
            {(close) => (
              <>
                {PRIORITIES.map((pr) => (
                  <DropdownItem
                    key={pr}
                    selected={pr === priority}
                    icon={<PriorityIcon priority={pr} size={13} />}
                    onClick={() => {
                      setPriority(pr)
                      close()
                    }}
                  >
                    {PRIORITY_LABELS[pr]}
                  </DropdownItem>
                ))}
              </>
            )}
          </Dropdown>
        </div>
        <div>
          <div className="my-item-title mb-1">描述</div>
          <textarea
            disabled={submitting}
            value={description}
            onChange={(e) => {
              setDescription(e.target.value)
              if (errorText) setErrorText(null)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing && !submitting) {
                e.preventDefault()
                void submit()
              }
            }}
            placeholder="添加描述…"
            className="my-input min-h-[90px] resize-none p-2 text-my-md leading-5"
          />
        </div>
      </div>
      {/* 底部操作 */}
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-my-line px-6 py-4">
        <Button variant="neutral" disabled={submitting} onClick={() => setCreateIssueOpen(false)}>
          取消
        </Button>
        {!name.trim() && !submitting ? <Tooltip label="请输入工作项名称">{submitButton}</Tooltip> : submitButton}
      </div>
    </div>
  )
}

/** 创建弹窗入口：保持 Modal 挂载以承载 115ms 关闭退场，仅在打开瞬间刷新表单会话。 */
export function CreateIssueModal(): JSX.Element {
  const open = useMy((s) => s.createIssueOpen)
  const setCreateIssueOpen = useMy((s) => s.setCreateIssueOpen)
  const prevOpen = useRef(false)
  const session = useRef(0)
  if (open && !prevOpen.current) session.current += 1
  prevOpen.current = open
  return (
    <Modal open={open} onClose={() => setCreateIssueOpen(false)} width={560} placement="center" ariaLabel="新建工作项">
      <CreateIssueForm key={session.current} />
    </Modal>
  )
}
