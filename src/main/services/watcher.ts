import { createNativeTreeWatcher, type NativeTreeFileEvent, type NativeTreeWatcher } from './native-tree-watcher'
import { PANEL_RUNTIME_PATH_RE } from './documents/paths'

export class TrellisWatcher {
  private watcher: NativeTreeWatcher | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private onChange: (() => void) | null = null
  private onFile: ((path: string, ev: NativeTreeFileEvent) => void) | null = null
  private generation = 0

  /**
   * @param onFile 文件级事件探针（不防抖，add/change 直通）——供 spec 同步等
   *   需要具体文件路径的消费方使用；不传则行为与原先完全一致。
   */
  start(root: string, onChange: () => void, onFile?: (path: string, ev: NativeTreeFileEvent) => void): void {
    this.stop()
    const generation = this.generation
    this.onChange = onChange
    this.onFile = onFile ?? null
    const debounced = (): void => {
      if (this.generation !== generation) return
      if (this.timer) clearTimeout(this.timer)
      this.timer = setTimeout(() => {
        if (this.generation === generation) this.onChange?.()
      }, 300)
      this.timer.unref()
    }
    const fileEvent = (path: string, ev: NativeTreeFileEvent): void => {
      if (this.generation !== generation) return
      debounced()
      this.onFile?.(path, ev)
    }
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
      onFile: fileEvent,
      onAnyChange: debounced
    })
  }

  stop(): void {
    this.generation += 1
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.watcher) {
      this.watcher.close().catch(() => undefined)
      this.watcher = null
    }
    this.onChange = null
    this.onFile = null
  }
}

function joinSafe(root: string, seg: string): string {
  return root.endsWith('\\') || root.endsWith('/') ? root + seg : `${root}/${seg}`
}
