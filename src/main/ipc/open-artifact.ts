import { z } from 'zod'
import { ipcEvent, ipcInvoke } from '../../shared/ipc-channels'
import { ipcFail, IpcErrorCode, type IpcFail } from '../../shared/ipc-errors'
import {
  openArtifactCreateInputSchema,
  openArtifactIntentInputSchema,
  openArtifactListInputSchema,
  openArtifactRenameInputSchema,
  openArtifactThreadEnableInputSchema,
  type OpenArtifactResult
} from '../../shared/open-artifact'
import { broadcastToWindows } from '../services/bridge'
import { openArtifactService } from '../services/open-artifact/service'
import { handle } from './registry'

const urlOrIdSchema = z.object({
  urlOrId: z.string().trim().min(1).max(2048),
  threadId: z.string().trim().min(1).max(200).optional()
}).strict()

const removeSchema = z.object({
  urlOrId: z.string().trim().min(1).max(2048)
}).strict()

const thumbnailSchema = z.object({
  urlOrId: z.string().trim().min(1).max(2048),
  force: z.boolean().optional()
}).strict()

const thumbnailsBatchSchema = z.object({
  ids: z.array(z.string().trim().min(1).max(200)).max(120),
  captureMissing: z.boolean().optional()
}).strict()

const threadStateSchema = z.object({
  threadId: z.string().trim().min(1).max(200)
}).strict()

function failFrom(error: unknown, fallback: string): IpcFail {
  if (error instanceof z.ZodError) {
    return ipcFail(IpcErrorCode.InvalidArg, `Open Artifact 参数无效：${error.issues[0]?.message ?? fallback}`)
  }
  const message = error instanceof Error ? error.message : fallback
  return ipcFail(IpcErrorCode.Upstream, message || fallback)
}

async function wrap<T>(action: () => Promise<T>, fallback: string): Promise<OpenArtifactResult<T>> {
  try {
    return { ok: true, ...(await action()) }
  } catch (error) {
    return failFrom(error, fallback)
  }
}

let eventBridgeInstalled = false

export function registerOpenArtifactIpc(): void {
  const service = openArtifactService()
  if (!eventBridgeInstalled) {
    eventBridgeInstalled = true
    service.onEvent((payload) => {
      broadcastToWindows(ipcEvent.openArtifactEvent, payload)
    })
  }

  handle(ipcInvoke.openArtifact.status, () =>
    wrap(async () => ({ status: service.getStatus() }), '获取 Open Artifact 状态失败'))

  handle(ipcInvoke.openArtifact.ensureRunning, () =>
    wrap(async () => ({ status: await service.ensureRunning() }), '启动 Open Artifact 运行态失败'))

  handle(ipcInvoke.openArtifact.stop, () =>
    wrap(async () => ({ status: await service.stop() }), '停止 Open Artifact 运行态失败'))

  handle(ipcInvoke.openArtifact.list, (_event, raw) =>
    wrap(async () => {
      const input = raw === undefined ? undefined : openArtifactListInputSchema.parse(raw)
      const items = await service.listArtifacts(input)
      return { items, status: service.getStatus() }
    }, '读取 Open Artifact 产物列表失败'))

  handle(ipcInvoke.openArtifact.types, () =>
    wrap(async () => ({ types: await service.listTypes() }), '读取 Open Artifact 产物类型失败'))

  handle(ipcInvoke.openArtifact.create, (_event, raw) =>
    wrap(async () => {
      const input = openArtifactCreateInputSchema.parse(raw)
      return { artifact: await service.createArtifact(input) }
    }, '创建 Open Artifact 产物失败'))

  handle(ipcInvoke.openArtifact.open, (_event, raw) =>
    wrap(async () => {
      const input = urlOrIdSchema.parse(raw)
      return { artifact: await service.openArtifact(input.urlOrId, input.threadId) }
    }, '打开 Open Artifact 产物失败'))

  handle(ipcInvoke.openArtifact.rename, (_event, raw) =>
    wrap(async () => {
      const input = openArtifactRenameInputSchema.parse(raw)
      return { artifact: await service.renameArtifact(input.urlOrId, input.title) }
    }, '重命名 Open Artifact 产物失败'))

  handle(ipcInvoke.openArtifact.remove, (_event, raw) =>
    wrap(async () => {
      const input = removeSchema.parse(raw)
      await service.removeArtifact(input.urlOrId)
      return { removed: true as const }
    }, '删除 Open Artifact 产物失败'))

  handle(ipcInvoke.openArtifact.thumbnail, (_event, raw) =>
    wrap(async () => {
      const input = thumbnailSchema.parse(raw)
      return service.getArtifactThumbnail(input)
    }, '获取 Open Artifact 缩略图失败'))

  handle(ipcInvoke.openArtifact.thumbnails, (_event, raw) =>
    wrap(async () => {
      const input = thumbnailsBatchSchema.parse(raw)
      return { items: await service.getArtifactThumbnailsBatch(input.ids, input.captureMissing) }
    }, '批量获取 Open Artifact 缩略图失败'))

  handle(ipcInvoke.openArtifact.detectIntent, (_event, raw) =>
    wrap(async () => {
      const input = openArtifactIntentInputSchema.parse(raw)
      return { suggestion: await service.detectIntent(input) }
    }, '识别产物创作意图失败'))

  handle(ipcInvoke.openArtifact.enableThread, (_event, raw) =>
    wrap(async () => {
      const input = openArtifactThreadEnableInputSchema.parse(raw)
      const { thread, status } = await service.enableThread(input)
      return { thread, status }
    }, '为当前会话启用 Artifacts 失败'))

  handle(ipcInvoke.openArtifact.threadState, (_event, raw) =>
    wrap(async () => {
      const input = threadStateSchema.parse(raw)
      return { thread: service.getThreadState(input.threadId) }
    }, '读取会话 Artifacts 状态失败'))
}
