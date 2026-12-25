import { hasDingTalkApi, type DingTalkApi } from '@shared/dingtalk-integration'
export function dingTalkBridge(): DingTalkApi | null {
  const candidate = window.crux?.dingtalkWorkspace
  return hasDingTalkApi(candidate) ? candidate : null
}
