import type { ComponentProps, JSX, ReactNode } from 'react'
import { DialogHost } from '../../components/Dialogs'
import { Toasts } from '../../components/Toasts'
import { CruxApp } from '../../crux/CruxApp'
import { attachWorkspaceSession } from '../../crux/store'
import { useMy } from '../../my/store'
import type { WorkspaceSession } from '@workspace/workspace'

export function attachBrowserWorkspace(workspace: WorkspaceSession): () => void {
  return attachWorkspaceSession(workspace.context(), () => workspace.isCurrent())
}

export function useWorkspaceFontSize() {
  return useMy(state => state.fontSize)
}

type SurfaceProps = Pick<NonNullable<ComponentProps<typeof CruxApp>>, 'webInvitation' | 'webSpaceAction'> & { children?: ReactNode }

export function BrowserWorkspaceSurface({ children, webInvitation, webSpaceAction }: SurfaceProps): JSX.Element {
  return <>
    <div className="crux-host-body"><CruxApp host="web" webInvitation={webInvitation} webSpaceAction={webSpaceAction} /></div>
    {children}
    <DialogHost />
    <Toasts />
  </>
}
