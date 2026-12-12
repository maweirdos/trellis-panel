import { join } from 'node:path'

export const jiraWorkspaceDirectory = (root: string): string => join(root, 'jira-workspace')
export const jiraPolicyFile = (directory: string): string => join(directory, 'policy-and-evidence.json')
export const gitlabWorkspaceFile = (root: string): string => join(root, 'gitlab-workspace-v1.json')
export const dingtalkWorkspaceFile = (root: string): string => join(root, 'dingtalk-workspace-v1.protected.json')
export const feishuWorkspaceFile = (root: string): string => join(root, 'feishu-workspace-v1.protected.json')
