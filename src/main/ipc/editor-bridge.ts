import { IdempotencyCache } from '@main/services/access/idempotency'
import { accessServer } from '@main/services/access/server'
import { getMainWindow } from '@main/state'
import { editorBridgeChannel, editorBridgeRequestSchema, type EditorBridgeReply } from '@shared/editor-bridge'
import { taskInputCanonical } from '@shared/team-canonical'
import { handle } from './registry'

export function registerEditorBridgeIpc(): void {
  const receipts = new IdempotencyCache()
  handle(editorBridgeChannel, async (event, raw): Promise<EditorBridgeReply> => {
    const main = getMainWindow()
    if (!main || main.isDestroyed() || event.sender.isDestroyed() || event.sender !== main.webContents
      || !event.senderFrame || event.senderFrame !== main.webContents.mainFrame) return { ok: false, error: '请从 Crux 主窗口管理编辑器接入。' }
    const parsed = editorBridgeRequestSchema.safeParse(raw)
    if (!parsed.success) return { ok: false, error: '请核对编辑器、安装预览和操作确认。' }
    const request = parsed.data
    const key = 'requestId' in request ? request.requestId : null
    const intent = taskInputCanonical(request)
    if (key && receipts.has(key)) {
      const original = receipts.peek<{ intent: string; reply: EditorBridgeReply }>(key)
      return original?.intent === intent ? original.reply : { ok: false, error: '原操作已绑定其他接入配置。' }
    }
    try {
      const { editorInstallations } = await import('@main/services/access/editor-installation')
      const reply: EditorBridgeReply = { ok: true, value: await editorInstallations.handle(request, accessServer.status().running) }
      if (key) receipts.put(key, { intent, reply })
      return reply
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : ''
      return { ok: false, error: /[\u4e00-\u9fff]/.test(message) ? message.slice(0, 300)
        : '接入文件或引擎状态已变化，请检查原安装和本机修改。' }
    }
  })
}
