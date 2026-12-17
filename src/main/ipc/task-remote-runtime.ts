import { dialog } from 'electron'
import { ipcInvoke } from '../../shared/ipc-channels'
import { IpcErrorCode, ipcFail } from '../../shared/ipc-errors'
import { taskRemoteRuntimeInputSchema } from '../../shared/task-remote-runtime'
import { appRuntime, type ApplicationTaskContextResolver } from '../services/app-runtime'
import { createRemoteRuntime } from '../services/app-runtime/remote-runtime'
import { captureAppWindowDocument } from '../services/window-navigation'
import { getProjectGeneration } from '../state'
import type { WindowDeps } from './deps'
import { handle } from './registry'

export function registerTaskRemoteRuntime(deps: WindowDeps, resolve: ApplicationTaskContextResolver): void {
  const run = createRemoteRuntime(appRuntime, resolve)
  handle(ipcInvoke.appRuntime.taskRemote, async (event, raw: unknown) => {
    const window = deps.getMain()
    const document = window && captureAppWindowDocument(window, event)
    if (!window || !document) return ipcFail(IpcErrorCode.Denied, '请从主窗口打开远程运行。')
    const parsed = taskRemoteRuntimeInputSchema.safeParse(raw)
    if (!parsed.success || parsed.data.query.workspaceKey === 'local') return ipcFail(IpcErrorCode.InvalidArg, '请核对团队任务。')
    const generation = getProjectGeneration()
    const current = () => document() && window === deps.getMain() && generation === getProjectGeneration()
    const decide = async (label: string, name: string, details: string[]) => {
      if (!current()) return false
      const decision = await dialog.showMessageBox(window, {
        type: 'question', title: '远程运行', message: `${label} · ${name}？`,
        detail: [`任务：${parsed.data.query.taskId}`, ...details].join('\n'),
        buttons: ['取消', label], cancelId: 0, defaultId: 0, noLink: true,
      })
      return current() && decision.response === 1
    }
    try {
      const result = await run(parsed.data, {
        current,
        confirmEnvironment(inspection) {
          const { snapshot, environment } = inspection
          if (snapshot.status !== 'known') return Promise.resolve(false)
          return decide('已核对环境', inspection.app.definition.name, [
            `副本：${snapshot.root}`, `工作目录：${snapshot.cwd}`, `配置修订：${snapshot.configRevision}`,
            `环境：${environment.selection}`, `环境文件：${snapshot.environment.envFiles.join(' → ') || '无'}`,
            `依赖：${environment.targets.map(item => `${item.key}=${item.endpoint}`).join('、') || '已声明无外部依赖'}`,
          ])
        },
        confirm(action, app, root, device) {
          if (action === 'enable') return decide('开启本机接收', app.definition.name, [
            `本机：${device}`, `副本：${root}`, `应用：${app.definition.id}`,
            '允许本人其他已配对设备查看实例状态和监听端口。每次操作都需要在本机确认。',
          ])
          return decide(action === 'stop' ? '停止并解绑' : '回传状态', app.definition.name, [
            `请求设备：${device}`, `副本：${root}`, `原实例：${app.run?.id ?? '无'}`,
            action === 'stop' ? '停止本任务独占的进程并解除引用。' : '回传当前实例状态和已核实的端口。',
          ])
        },
        confirmStart(device, preview) {
          return decide('启动并引用', preview.name, [
            `请求设备：${device}`, `副本：${preview.root}`, `工作目录：${preview.cwd}`,
            `配置修订：${preview.revision}`, `命令：${preview.command}`,
            `副本使用：${preview.workcopyAccess === 'consumer' ? '只读消费源码' : '可能写入源码或配置'}`,
            `环境文件：${preview.envFiles.join(' → ') || '无'}`, `覆盖变量：${preview.overrideKeys.join('、') || '无'}`,
            `端口：${preview.ports.map(port => `${port.host}:${port.port}`).join('、') || '未声明'}`,
          ])
        },
      })
      return current() ? result : ipcFail(IpcErrorCode.Conflict, '原窗口或项目已切换，请回原任务查看结果。')
    } catch {
      return ipcFail(IpcErrorCode.Io, '无法确认远程运行记录，请回原任务核对。')
    }
  })
}
