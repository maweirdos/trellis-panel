import { GitCompare, Save, X } from 'lucide-react'
import type { CSSProperties, JSX } from 'react'
import { Button, Modal } from '@/my/ui'
import { statusLabel } from '@/utils/labels'
import type { TaskInfo, TaskPatch } from '@shared/types'

const FIELD_LABEL: Record<string, string> = {
  title: '标题',
  description: '描述',
  status: '状态',
  priority: '优先级',
  assignee: '负责人',
  notes: '备注',
  branch: '分支',
  pr_url: 'PR 链接',
  subtasks: '子任务'
}

/** 任务修改预览：保存前逐字段对比旧值 → 新值。 */
export function DiffModal({
  task,
  pending,
  saving,
  error,
  onCancel,
  onSave
}: {
  task: TaskInfo
  pending: TaskPatch
  saving: boolean
  error: string | null
  onCancel: () => void
  onSave: () => void
}): JSX.Element {
  const r = task.record
  const entries = Object.entries(pending) as Array<[keyof TaskPatch, unknown]>
  if (!r) return <></>

  return (
    <Modal open placement="center" ariaLabel="保存预览" onClose={onCancel} width={420}>
      <div className="flex max-h-[min(80vh,var(--my-modal-max-height))] flex-col">
        <div className="flex items-center gap-2 border-b border-my-line px-4 py-2.5">
          <GitCompare size={13} className="text-my-icon-accent" />
          <span className="my-item-title tabular-nums">保存预览 · {entries.length} 处修改</span>
          <button type="button" className="my-icon-control ml-auto" onClick={onCancel} aria-label="关闭保存预览">
            <X size={14} />
          </button>
        </div>
        <div className="my-scrollbar min-h-0 flex-1 overflow-y-auto p-3">
          {entries.map(([field, newVal], index) => {
            const oldVal = (r as unknown as Record<string, unknown>)[field]
            const fmt = (v: unknown): string => {
              if (v === null || v === undefined || v === '') return '（空）'
              if (Array.isArray(v)) return v.join('\n')
              return String(v)
            }
            return (
              <div
                key={String(field)}
                className="my-stagger-item mb-2.5 rounded-my-base border border-my-line bg-my-layer-1 px-3 py-2"
                style={{ '--my-stagger-delay': `calc(${Math.min(index, 5)} * var(--my-motion-press))` } as CSSProperties}
              >
                <div className="mb-1 text-my-2xs font-medium text-my-secondary">
                  {FIELD_LABEL[String(field)] ?? String(field)}
                  {String(field) === 'status' && (
                    <span className="ml-1.5 text-my-tertiary">
                      （{statusLabel(String(oldVal))} → {statusLabel(String(newVal))}）
                    </span>
                  )}
                </div>
                <div className="space-y-1 whitespace-pre-wrap break-words text-my-xs leading-5">
                  <div className="rounded-my-base bg-my-danger-subtle px-2 py-0.5 text-my-danger-text line-through">
                    {fmt(oldVal)}
                  </div>
                  <div className="rounded-my-base bg-my-success-subtle px-2 py-0.5 text-my-success-text">
                    {fmt(newVal)}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
        {error && <p role="alert" className="my-subview-stage px-3 pb-2 text-my-xs text-my-danger-text">{error}</p>}
        <div className="flex shrink-0 justify-end gap-2 border-t border-my-line px-3 py-2.5">
          <Button variant="ghost" onClick={onCancel}>继续编辑</Button>
          <Button
            variant="primary"
            aria-busy={saving}
            aria-disabled={saving}
            onClick={onSave}
          >
            <Save size={12} /> {saving ? '正在写入' : error ? '重试写入' : '确认写入'}
          </Button>
        </div>
      </div>
    </Modal>
  )
}
