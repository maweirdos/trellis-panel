import { createDingTalkWorkspaceClient, createExternalWorkClient, createFeishuWorkspaceClient, createGitlabWorkspaceClient, createJiraWorkspaceClient } from '@main/services/daemon-client/provider-workspaces'
import { getProjectGeneration, getProjectRoot } from '@main/state'
import type { WindowDeps } from './deps'
import { registerDingTalkIntegrationIpc } from './dingtalk-integration'
import { registerExternalWorkIpc } from './external-work'
import { registerFeishuIntegrationIpc } from './feishu-integration'
import { registerGitlabIntegrationIpc } from './gitlab-integration'
import { registerJiraIntegrationIpc } from './jira-integration'

/** Native window/frame authority and GUI selection precede every provider facade.
 * All provider stores/workers remain in the single leased daemon. */
export function registerProviderWorkspacesIpc(deps: WindowDeps): void {
  const isMainFrame = (event: Electron.IpcMainInvokeEvent): boolean => {
    const main = deps.getMain()
    return Boolean(main && !main.isDestroyed() && !event.sender.isDestroyed() && main.webContents.id === event.sender.id && event.senderFrame === main.webContents.mainFrame)
  }
  const selection = { root: getProjectRoot, generation: getProjectGeneration }
  registerJiraIntegrationIpc(({ signal }) => createJiraWorkspaceClient(selection, signal), isMainFrame)
  registerExternalWorkIpc(({ signal }) => createExternalWorkClient(selection, signal), isMainFrame)
  registerGitlabIntegrationIpc(createGitlabWorkspaceClient(selection), isMainFrame)
  registerDingTalkIntegrationIpc(createDingTalkWorkspaceClient(selection), isMainFrame)
  registerFeishuIntegrationIpc(createFeishuWorkspaceClient(selection), isMainFrame)
}
