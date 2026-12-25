import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import {
  killWindowsProcessTree,
  type PtyBackendAdapter,
  type PtyExitInfo,
  type PtyProcessHandle,
  type PtySpawnOptions,
} from './pty-adapter'

interface NodePtyDisposable {
  dispose(): void
}

interface NodePtyInstance {
  readonly pid: number
  write(data: string): void
  resize(columns: number, rows: number): void
  pause(): void
  resume(): void
  kill(signal?: string): void
  onData(listener: (data: string) => void): NodePtyDisposable
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): NodePtyDisposable
}

interface NodePtyModule {
  spawn(
    file: string,
    args: string[] | string,
    options: {
      name?: string
      cols?: number
      rows?: number
      cwd?: string
      env?: Record<string, string | undefined>
      useConpty?: boolean
      useConptyDll?: boolean
    },
  ): NodePtyInstance
}

let cachedNodePty: NodePtyModule | null = null

function loadNodePty(): NodePtyModule {
  if (cachedNodePty) return cachedNodePty
  const baseUrl = typeof import.meta?.url === 'string' && import.meta.url
    ? import.meta.url
    : pathToFileURL(__filename).href
  const req = createRequire(baseUrl)
  // 打包态下 node-pty 完整解包在 app.asar.unpacked；显式重写入口路径确保其内部
  // worker_threads (conoutSocketWorker.js) 与 conpty.dll / OpenConsole.exe 均从解包目录加载。
  const resolved = req.resolve('node-pty')
  const unpacked = resolved.replace(/([\\/])app\.asar([\\/])/i, '$1app.asar.unpacked$2')
  const target = unpacked !== resolved && existsSync(unpacked) ? unpacked : resolved
  cachedNodePty = req(target) as NodePtyModule
  return cachedNodePty
}

export class NodePtyAdapter implements PtyBackendAdapter {
  readonly kind = 'node-pty' as const

  spawn(options: PtySpawnOptions): PtyProcessHandle {
    const nodePty = loadNodePty()
    const pty = nodePty.spawn(options.executable, [...options.args], {
      name: 'xterm-256color',
      cols: options.cols,
      rows: options.rows,
      cwd: options.cwd,
      env: options.env,
      ...(process.platform === 'win32'
        ? {
            useConpty: true,
            useConptyDll: false,
          }
        : {}),
    })

    let exited = false
    let ptyDisposed = false
    const exitWaiters = new Set<() => void>()
    const exitListeners = new Set<(exit: PtyExitInfo) => void>()

    const disposePtyOnce = (): void => {
      if (ptyDisposed) return
      ptyDisposed = true
      try {
        pty.kill()
      } catch {
        // ignore
      }
    }

    const exitSubscription = pty.onExit((raw) => {
      exited = true
      const normalized: PtyExitInfo = {
        exitCode: typeof raw.exitCode === 'number' ? raw.exitCode : null,
        signal: typeof raw.signal === 'number' ? raw.signal : null,
      }
      for (const listener of [...exitListeners]) {
        try {
          listener(normalized)
        } catch {
          // 单个监听器异常不得阻断其他退出通知
        }
      }
      for (const resolveWait of exitWaiters) resolveWait()
      exitWaiters.clear()
      exitSubscription.dispose()
      // Windows 下 node-pty 的 conoutSocketWorker 内部 net.Server 不会随子进程自然退出而自关，
      // 必须显式触发 pty.kill() 释放 worker_threads.Worker 与 ConPTY 句柄。
      if (process.platform === 'win32') {
        disposePtyOnce()
      }
    })

    const waitForExit = (timeoutMs: number): Promise<boolean> => {
      if (exited) return Promise.resolve(true)
      return new Promise((resolve) => {
        let timer: ReturnType<typeof setTimeout> | null = null
        const done = (): void => {
          if (timer) clearTimeout(timer)
          exitWaiters.delete(done)
          resolve(exited)
        }
        exitWaiters.add(done)
        timer = setTimeout(() => {
          exitWaiters.delete(done)
          resolve(exited)
        }, timeoutMs)
        timer.unref()
      })
    }

    return {
      get pid(): number | null {
        return typeof pty.pid === 'number' && pty.pid > 0 ? pty.pid : null
      },
      backend: 'node-pty',
      write(data: string): void {
        if (exited) return
        pty.write(data)
      },
      resize(cols: number, rows: number): void {
        if (exited) return
        try {
          pty.resize(cols, rows)
        } catch {
          // 并发退出瞬间忽略 ConPTY resize 竞态错误
        }
      },
      pause(): void {
        if (exited) return
        try {
          pty.pause()
        } catch {
          // 忽略已关闭管道暂停异常
        }
      },
      resume(): void {
        if (exited) return
        try {
          pty.resume()
        } catch {
          // 忽略已关闭管道恢复异常
        }
      },
      async killTree(gracefulMs = 300): Promise<void> {
        const pid = typeof pty.pid === 'number' && pty.pid > 0 ? pty.pid : null
        if (process.platform === 'win32') {
          if (!exited && pid !== null) {
            // Windows 下先通过 taskkill /T /F 销毁整棵子进程树（防止孤儿子进程占住 Worktree 目录句柄）
            await killWindowsProcessTree(pid, 4_000)
          }
          // 无论是否已自然退出，均确保调用一次 pty.kill() 释放 ConPTY 与 conoutSocketWorker
          disposePtyOnce()
          await waitForExit(Math.max(gracefulMs, 1_500))
          return
        }
        if (exited) return
        try {
          pty.kill('SIGTERM')
        } catch {
          // ignore
        }
        const stopped = await waitForExit(gracefulMs)
        if (!stopped) {
          try {
            pty.kill('SIGKILL')
          } catch {
            // ignore
          }
          await waitForExit(1_000)
        }
      },
      onData(listener: (chunk: string | Buffer) => void): () => void {
        const disposable = pty.onData((chunk) => listener(chunk))
        return () => disposable.dispose()
      },
      onExit(listener: (exit: PtyExitInfo) => void): () => void {
        exitListeners.add(listener)
        return () => {
          exitListeners.delete(listener)
        }
      },
    }
  }
}
