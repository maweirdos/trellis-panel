import { fork, type ChildProcess } from 'node:child_process'
import { dirname } from 'node:path'
import { notificationText, pluginApiVersion, pluginLimits, pluginReply, type NotificationText, type PluginBundle, type PluginFailure, type PluginReply } from '../../../shared/contracts/plugin.mts'

export interface PluginRuntime {
  executable: string
  worker: string
  electron: boolean
}

export function invokePlugin(runtime: PluginRuntime, bundle: PluginBundle, input: NotificationText, signal: AbortSignal): Promise<PluginReply> {
  const text = notificationText.safeParse(input)
  if (!text.success) return Promise.resolve({ ok: false, code: 'invalid' })
  if (signal.aborted) return Promise.resolve({ ok: false, code: 'cancelled' })
  return new Promise(resolve => {
    const { executable, worker, electron } = runtime
    let child: ChildProcess
    try {
      child = fork(worker, [], {
        execPath: executable,
        execArgv: [
          '--max-old-space-size=48', '--wasm-max-mem-pages=1', '--wasm-max-table-size=0',
          '--wasm-max-committed-code-mb=16', '--disable-proto=throw',
          ...(electron ? [] : ['--permission', `--allow-fs-read=${worker}`, '--allow-worker'])
        ],
        cwd: dirname(worker),
        windowsHide: true,
        env: { SystemRoot: process.env.SystemRoot, ...(electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc']
      })
    } catch { return resolve({ ok: false, code: 'crash' }) }
    let reply: PluginReply | undefined
    let stopped: PluginFailure | undefined
    const stop = (reason: PluginFailure): void => {
      if (stopped) return
      stopped = reason
      child.kill('SIGKILL')
    }
    const abort = (): void => stop('cancelled')
    const timeout = setTimeout(() => stop('timeout'), pluginLimits.deadlineMs)
    signal.addEventListener('abort', abort, { once: true })
    child.on('error', () => stop('crash'))
    child.on('message', raw => {
      if (!raw || typeof raw !== 'object' || !('apiVersion' in raw) || raw.apiVersion !== pluginApiVersion || !('reply' in raw)) return stop('invalid')
      const parsed = pluginReply.safeParse(raw.reply)
      if (reply || !parsed.success) return stop('output')
      reply = parsed.data
    })
    child.once('close', status => {
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
      if (stopped || status !== 0 || !reply) return resolve({ ok: false, code: stopped ?? (status === 2 ? 'timeout' : status === 3 ? 'invalid' : 'crash') })
      resolve(reply)
    })
    if (child.connected) child.send({ apiVersion: bundle.manifest.apiVersion, module: bundle.module, text: text.data, limits: pluginLimits }, error => {
      if (error) stop('crash')
    })
  })
}
