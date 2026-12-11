/**
 * 桌面端意图预热处理器注册（仅由桌面宿主 `App.tsx` 引入，确保 `team-web` 不触达桌面独占视图）。
 * 所有目标模块均使用动态 `import()`，绝不进入启动静态闭包。
 */
import { registerIntentPrewarmHandler } from './utils/intent-prewarm'

let installed = false

export function installDesktopIntentPrewarmHandlers(): void {
  if (installed) return
  installed = true

  registerIntentPrewarmHandler('conversation.compose', async () => {
    await Promise.allSettled([
      import('./conversation-workbench/ConversationWorkbench'),
      import('./pages/Chat'),
    ])
  })

  registerIntentPrewarmHandler('diff.open', async () => {
    await Promise.allSettled([
      import('./reader/DocumentDiffPanel'),
      import('./my/git/UnifiedDiff'),
    ])
  })

  registerIntentPrewarmHandler('whiteboard.open', async () => {
    await import('./creations/WhiteboardEntry')
  })

  registerIntentPrewarmHandler('settings.integrations', async () => {
    await import('./my/pages/integrations/IntegrationsPage')
  })
}
