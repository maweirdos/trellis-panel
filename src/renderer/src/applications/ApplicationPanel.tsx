import { PackagePlus, Plus, RefreshCw } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type JSX } from 'react'
import { hasIpc } from '@/api'
import { Button, Modal, ModalPresence, Tooltip } from '@/my/ui'
import { useInteractionActive, useInteractionGuard } from '@/utils/interaction-scope'
import type { ApplicationDefinition, ApplicationSummary } from '@shared/app-runtime'
import { ApplicationConfigDialog } from './ApplicationConfigDialog'
import { ApplicationList } from './ApplicationList'
import { applicationsGeneration, refreshApplications, removeApplication, runApplication, useApplications, type ApplicationEditor } from './useApplications'

type EditorSession = {
  id: number
  editor: ApplicationEditor
  root: string
  generation: number
  opener: HTMLButtonElement
}

function RemoveApplicationDialog({ definition, generation, onClose }: {
  definition: ApplicationDefinition
  generation: number
  onClose: () => void
}): JSX.Element {
  const [error, setError] = useState<string | null>(null)
  const [removing, setRemoving] = useState(false)

  const remove = async (): Promise<void> => {
    if (removing) return
    setRemoving(true)
    setError(null)
    const failure = await removeApplication(definition, generation)
    if (failure) {
      setError(failure)
      setRemoving(false)
    } else {
      onClose()
    }
  }

  return (
    <Modal open onClose={() => { if (!removing) onClose() }} placement="center" ariaLabel="删除应用配置">
      <div className="my-run-config-remove my-scrollbar p-5">
        <h2 className="text-my-lg font-medium text-my-primary">删除应用配置</h2>
        <p className="mt-3 break-words text-my-sm text-my-secondary">删除“{definition.name}”的本机启动配置？</p>
        {error && <p role="alert" className="my-application-message mt-3 text-my-danger-text">{error}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" disabled={removing} onClick={onClose}>取消</Button>
          <Button className="my-run-config-submit" variant="danger" disabled={removing} aria-busy={removing} onClick={() => void remove()}>
            {removing ? '删除中' : '删除'}
          </Button>
        </div>
      </div>
    </Modal>
  )
}

export function ApplicationRuntimeView(): JSX.Element {
  const state = useApplications()
  const active = useInteractionActive()
  const canInteract = useInteractionGuard()
  const enabled = active && hasIpc && Boolean(state.root)
  const [session, setSession] = useState<EditorSession | null>(null)
  const sequence = useRef(0)
  const addButton = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef<HTMLButtonElement | null>(null)

  // The dock can outlive this page. A dialog belongs only to the page and project that opened it.
  useLayoutEffect(() => {
    if (session && (!active || session.generation !== state.generation)) setSession(null)
  }, [active, session, state.generation])

  useLayoutEffect(() => () => {
    sequence.current += 1
    restoreFocus.current = null
  }, [active, state.generation])

  useLayoutEffect(() => {
    const opener = restoreFocus.current
    if (session || !opener) return
    restoreFocus.current = null
    if (!canInteract()) return
    const target = opener.isConnected && !opener.disabled ? opener : addButton.current
    target?.focus({ preventScroll: true })
  }, [session, canInteract])

  const openEditor = (editor: ApplicationEditor, opener: HTMLButtonElement): void => {
    if (!enabled || !state.root || state.generation !== applicationsGeneration() || !canInteract()) return
    setSession({ id: ++sequence.current, editor, opener, root: state.root, generation: state.generation })
  }

  const closeEditor = (current: EditorSession, run?: ApplicationSummary): void => {
    if (current.id !== sequence.current || current.generation !== applicationsGeneration() || !canInteract()) return
    sequence.current += 1
    restoreFocus.current = current.opener
    setSession(null)
    if (run) void runApplication(run, 'start', current.generation)
  }

  return (
    <section key={state.generation} aria-label="项目应用运行" className="flex h-full min-h-0 min-w-0 flex-col">
      <div className="mb-4 flex shrink-0 flex-wrap items-center gap-2">
        <h2 className="min-w-0 flex-1 text-my-md font-medium text-my-primary">应用</h2>
        <div className="flex shrink-0 items-center gap-1">
          <Tooltip label="刷新应用">
            <button type="button" className="my-icon-control my-application-refresh" aria-label="刷新应用" aria-busy={state.loading}
              disabled={!enabled || state.loading} onClick={() => void refreshApplications()}>
              <RefreshCw size={14} className={state.loading ? 'my-application-spin motion-safe:animate-spin' : undefined} aria-hidden="true" />
            </button>
          </Tooltip>
          <Tooltip label="导入 npm 脚本">
            <button type="button" className="my-icon-control" aria-label="导入 npm 脚本" aria-haspopup="dialog"
              disabled={!enabled} onClick={(event) => openEditor({ kind: 'new', npm: true }, event.currentTarget)}>
              <PackagePlus size={15} aria-hidden="true" />
            </button>
          </Tooltip>
          <Tooltip label="添加应用">
            <button ref={addButton} type="button" className="my-icon-control" aria-label="添加应用" aria-haspopup="dialog"
              disabled={!enabled} onClick={(event) => openEditor({ kind: 'new', npm: false }, event.currentTarget)}>
              <Plus size={15} aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
      </div>
      <div className="my-scrollbar min-h-0 flex-1 overflow-y-auto">
        <ApplicationList onOpenEditor={openEditor} />
      </div>
      <ModalPresence value={active && session?.generation === state.generation ? session : null}>
        {(current) => current.editor.kind === 'remove' ? (
          <RemoveApplicationDialog key={current.id} definition={current.editor.definition} generation={current.generation}
            onClose={() => closeEditor(current)} />
        ) : (
          <ApplicationConfigDialog key={current.id} root={current.root} generation={current.generation}
            definition={current.editor.kind === 'edit' ? current.editor.definition : undefined}
            npm={current.editor.kind === 'new' && current.editor.npm}
            onClose={(run) => closeEditor(current, run)} />
        )}
      </ModalPresence>
    </section>
  )
}
