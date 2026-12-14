import { createNativeTreeWatcher, type NativeTreeFileEvent, type NativeTreeWatcher } from './native-tree-watcher'
import { PANEL_RUNTIME_PATH_RE } from './documents/paths'

export class ProjectWatcher {
  private watcher: NativeTreeWatcher | null = null
  private generation = 0

  /**
   * @param onFile 文件级事件探针（不防抖，add/change 直通）——供 spec 同步等
   *   需要具体文件路径的消费方使用；不传则行为与原先完全一致。
   */
  start(root: string, onChange: (path?: string) => void, onFile?: (path: string, ev: NativeTreeFileEvent) => void): void {
    this.stop()
    const generation = this.generation
    // 使用单句柄原生递归监听（Windows 底层 ReadDirectoryChangesW）替代 chokidar，
    // 内置忽略 node_modules / .git / worktrees / .backup-*，并叠加 .panel/runtime 观测隔离。
    this.watcher = createNativeTreeWatcher(joinSafe(root, '.trellis'), {
      maxDepth: 8,
      persistent: false,
      debounceMs: 50,
      ignored: [
        // S0 观测隔离（design §4.1/§5.2）：精确忽略 .panel/runtime（回执/绑定等
        // runtime 写入不触发全项目重扫与正文 loading）；不扩大到整个 .panel，
        // 未来 .panel 下的任务批准资料仍应被普通扫描看见。
        PANEL_RUNTIME_PATH_RE
      ],
      onFile: (path, event) => {
        if (this.generation !== generation) return
        onChange(path)
        onFile?.(path, event)
      },
      onAnyChange: () => {
        if (this.generation === generation) onChange()
      }
    })
  }

  stop(): void {
    this.generation += 1
    if (this.watcher) {
      this.watcher.close().catch(() => undefined)
      this.watcher = null
    }
  }
}

function joinSafe(root: string, seg: string): string {
  return root.endsWith('\\') || root.endsWith('/') ? root + seg : `${root}/${seg}`
}
