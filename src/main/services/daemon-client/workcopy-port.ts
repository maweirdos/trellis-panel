import { installWorkcopyUseClientPort } from '@main/services/workcopy-use/client'
import { daemonClientContext } from './manager'

/** GUI 主进程侧工作副本端口实现：懒加载 daemon-client/runtime，避免启动期静态拉入全量协议。 */
export function installGuiWorkcopyUseClientPort(): () => void {
  return installWorkcopyUseClientPort({
    async getContext() {
      const ctx = await daemonClientContext()
      return { directory: ctx.directory, owner: ctx.owner }
    },
    async call(root, method, body, commandId) {
      const { nativeDomainCall } = await import('./runtime')
      return nativeDomainCall(root, method, body, commandId)
    }
  })
}
