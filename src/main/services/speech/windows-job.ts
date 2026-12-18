import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { app } from 'electron'
import { profileData, profileRoot } from '@main/platform/storage-paths'
import { protectDirectory } from '@main/platform/windows-native'
import { createAcpJobOwner, type AcpJobOwner } from '@main/services/workcopy-use/acp-jobs'
import type { SpeechAcceleration, SpeechGpuDevice } from '@shared/speech'

const REPLY_PREFIX = '__CRUX_SPEECH__:'

export interface NativeSpeechOptions {
  readonly timestamps: 'none'
  readonly task?: 'translate'
  readonly targetLanguage?: 'en'
  readonly language?: string
  readonly vocabulary?: readonly string[]
}

export interface SpeechWorkerSession {
  readonly backend: string
  readonly languages: string[]
  readonly supportsStreaming: boolean
  readonly supportsLongForm: boolean
  readonly supportsTranslation: boolean
  readonly supportsVocabulary: boolean
  transcribe(input: {
    pcm: Float32Array
    options: NativeSpeechOptions
    filterSilence: boolean
    vadPath?: string
    signal: AbortSignal
  }): Promise<string>
  dispose(): Promise<void>
}

interface WorkerReply {
  readonly id?: string
  readonly ok: boolean
  readonly text?: string
  readonly error?: string
  readonly backend?: string
  readonly languages?: unknown
  readonly supportsStreaming?: boolean
  readonly supportsLongForm?: boolean
  readonly supportsTranslation?: boolean
  readonly supportsVocabulary?: boolean
  readonly devices?: unknown
}

function workerEnv(acceleration: SpeechAcceleration): Record<string, string | undefined> {
  const sysRoot = process.env.SystemRoot
  const base: Record<string, string | undefined> = {
    SystemRoot: sysRoot,
    WINDIR: process.env.WINDIR ?? sysRoot,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    PATH: sysRoot ? `${join(sysRoot, 'System32')};${sysRoot}` : process.env.PATH,
  }
  if (acceleration === 'cpu') {
    base.TRANSCRIBE_BACKENDS = 'cpu'
  } else {
    // Allow Vulkan ICD loader on Windows to discover installed GPU drivers.
    base.LOCALAPPDATA = process.env.LOCALAPPDATA
    base.APPDATA = process.env.APPDATA
    base.USERPROFILE = process.env.USERPROFILE
    base.PROGRAMDATA = process.env.PROGRAMDATA
    base.PROGRAMFILES = process.env.PROGRAMFILES
  }
  return base
}

async function createSpeechJobContext(workRoot: string): Promise<{
  job: AcpJobOwner
  sessionKey: string
  cleanup: () => Promise<void>
}> {
  const speechDir = profileData(profileRoot(app)).speech
  await mkdir(speechDir, { recursive: true })
  const parent = await realpath(speechDir)
  const directory = await mkdtemp(join(parent, 'job-'))
  const removeJournal = async (): Promise<void> => {
    try {
      const entry = await lstat(directory)
      if (!entry.isDirectory() || entry.isSymbolicLink()) return
      const actual = await realpath(directory)
      const child = relative(parent, actual)
      if (child === basename(directory) && /^job-[\w-]+$/.test(child) && isAbsolute(actual)) {
        await rm(actual, { recursive: true, force: true })
      }
    } catch {
      // already cleaned
    }
  }
  const sessionKey = randomUUID()
  let job: AcpJobOwner
  try {
    await protectDirectory(directory)
    job = await createAcpJobOwner(directory, workRoot, {
      kind: 'agent',
      id: sessionKey,
      generation: randomUUID(),
      label: 'crux 本地语音',
    })
  } catch (error) {
    await removeJournal()
    throw error
  }
  let cleaned = false
  const cleanup = async (): Promise<void> => {
    if (cleaned) return
    cleaned = true
    await job.cleanupAll().catch(() => {})
    await removeJournal()
  }
  return { job, sessionKey, cleanup }
}

function encodeFrame(meta: object, pcm?: Float32Array): Buffer {
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8')
  const binBuf = pcm ? Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength) : Buffer.alloc(0)
  const header = Buffer.alloc(8)
  header.writeUInt32LE(metaBuf.byteLength, 0)
  header.writeUInt32LE(binBuf.byteLength, 4)
  return binBuf.byteLength > 0 ? Buffer.concat([header, metaBuf, binBuf]) : Buffer.concat([header, metaBuf])
}

export async function discoverSpeechGpuDevices(
  node: string,
  worker: string,
): Promise<SpeechGpuDevice[]> {
  const workRoot = await realpath(dirname(worker))
  const ctx = await createSpeechJobContext(workRoot)
  try {
    const launch = {
      launchId: randomUUID(),
      purpose: 'agent' as const,
      scope: { kind: 'runtime-session' as const, sessionKey: ctx.sessionKey },
      command: node,
      args: [worker, '--discover'],
      cwd: workRoot,
    }
    const child = ctx.job.spawn(launch, {
      cwd: workRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: workerEnv('auto'),
    })
    let stdout = ''
    let resolved = false
    const result = new Promise<SpeechGpuDevice[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!resolved) {
          resolved = true
          reject(new Error('GPU 设备探测超时'))
        }
      }, 10_000)
      const finish = (fn: () => void) => {
        if (resolved) return
        resolved = true
        clearTimeout(timer)
        fn()
      }
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
        if (stdout.length > 256 * 1024) finish(() => reject(new Error('GPU 设备输出超限')))
      })
      child.stderr?.resume()
      child.once('error', (error) => finish(() => reject(error)))
      child.once('close', () => {
        finish(() => {
          const line = stdout.split(/\r?\n/).find((item) => item.startsWith(REPLY_PREFIX))
          if (!line) {
            resolve([])
            return
          }
          try {
            const reply = JSON.parse(line.slice(REPLY_PREFIX.length)) as WorkerReply
            if (!reply.ok || !Array.isArray(reply.devices)) {
              resolve([])
              return
            }
            const devices = reply.devices.filter(
              (item): item is SpeechGpuDevice =>
                typeof item === 'object' &&
                item !== null &&
                typeof (item as SpeechGpuDevice).id === 'string' &&
                typeof (item as SpeechGpuDevice).name === 'string',
            )
            resolve(devices)
          } catch {
            resolve([])
          }
        })
      })
    })
    if (!child.pid) throw new Error('语音设备探测进程启动失败')
    await ctx.job.spawned({ ...launch, pid: child.pid, startedAt: new Date().toISOString() })
    return await result
  } finally {
    await ctx.cleanup()
  }
}

export async function spawnSpeechWorker(input: {
  node: string
  worker: string
  modelPath: string
  acceleration: SpeechAcceleration
  signal: AbortSignal
}): Promise<SpeechWorkerSession> {
  input.signal.throwIfAborted()
  const root = await realpath(dirname(input.modelPath))
  const ctx = await createSpeechJobContext(root)
  let disposed = false
  let pending:
    | {
        id: string
        resolve: (reply: WorkerReply) => void
        reject: (error: Error) => void
      }
    | undefined

  const failPending = (error: Error) => {
    const active = pending
    pending = undefined
    active?.reject(error)
  }

  let child: ReturnType<AcpJobOwner['spawn']>
  try {
    const launch = {
      launchId: randomUUID(),
      purpose: 'agent' as const,
      scope: { kind: 'runtime-session' as const, sessionKey: ctx.sessionKey },
      command: input.node,
      args: [input.worker, '--ipc'],
      cwd: root,
    }
    child = ctx.job.spawn(launch, {
      cwd: root,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: workerEnv(input.acceleration),
    })

    let lineBuf = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      lineBuf += chunk.toString('utf8')
      let newlineIndex = lineBuf.indexOf('\n')
      while (newlineIndex !== -1) {
        const line = lineBuf.slice(0, newlineIndex).replace(/\r$/, '')
        lineBuf = lineBuf.slice(newlineIndex + 1)
        if (line.startsWith(REPLY_PREFIX)) {
          try {
            const reply = JSON.parse(line.slice(REPLY_PREFIX.length)) as WorkerReply
            if (pending && (!reply.id || reply.id === pending.id)) {
              const target = pending
              pending = undefined
              if (reply.ok) target.resolve(reply)
              else target.reject(new Error(reply.error || '本地语音转写失败'))
            }
          } catch {
            // ignore malformed line
          }
        }
        newlineIndex = lineBuf.indexOf('\n')
      }
      if (lineBuf.length > 512 * 1024) {
        failPending(new Error('语音进程输出超过限制'))
      }
    })
    child.stderr?.resume()
    child.stdin?.on('error', (error) => failPending(error))
    child.stdout?.on('error', (error) => failPending(error))
    child.once('error', (error) => failPending(error))
    child.once('close', (code) => {
      disposed = true
      failPending(new Error(`语音工作进程已退出（${code ?? 'killed'}）`))
    })

    if (!child.pid) throw new Error('语音工作进程未启动')
    await ctx.job.spawned({ ...launch, pid: child.pid, startedAt: new Date().toISOString() })
  } catch (error) {
    await ctx.cleanup()
    throw error
  }

  const dispose = async (): Promise<void> => {
    if (disposed) {
      await ctx.cleanup()
      return
    }
    disposed = true
    failPending(new Error('语音工作进程已停止'))
    try {
      child.stdin?.end()
    } catch {
      // ignore
    }
    await ctx.cleanup()
  }

  const request = async (
    meta: Record<string, unknown>,
    pcm: Float32Array | undefined,
    signal: AbortSignal,
  ): Promise<WorkerReply> => {
    if (disposed) throw new Error('语音工作进程已停止')
    if (pending) throw new Error('语音工作进程正忙')
    signal.throwIfAborted()
    const id = randomUUID()
    const payload = encodeFrame({ ...meta, id }, pcm)
    return await new Promise<WorkerReply>((resolve, reject) => {
      const onAbort = () => {
        if (pending?.id === id) {
          pending = undefined
          reject(new Error('语音操作已取消'))
          void dispose()
        }
      }
      signal.addEventListener('abort', onAbort, { once: true })
      pending = {
        id,
        resolve: (reply) => {
          signal.removeEventListener('abort', onAbort)
          resolve(reply)
        },
        reject: (error) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      }
      child.stdin?.write(payload, (error) => {
        if (error && pending?.id === id) {
          signal.removeEventListener('abort', onAbort)
          pending = undefined
          reject(error)
        }
      })
    })
  }

  let loaded: WorkerReply
  try {
    loaded = await request(
      { kind: 'load', path: input.modelPath, acceleration: input.acceleration },
      undefined,
      input.signal,
    )
  } catch (error) {
    await dispose()
    throw error
  }

  return {
    backend: loaded.backend ?? 'unknown',
    languages: Array.isArray(loaded.languages)
      ? loaded.languages.filter((entry): entry is string => typeof entry === 'string')
      : [],
    supportsStreaming: loaded.supportsStreaming === true,
    supportsLongForm: loaded.supportsLongForm === true,
    supportsTranslation: loaded.supportsTranslation === true,
    supportsVocabulary: loaded.supportsVocabulary === true,
    async transcribe({ pcm, options, filterSilence, vadPath, signal }) {
      const reply = await request(
        { kind: 'transcribe', options, filterSilence, vadPath },
        pcm,
        signal,
      )
      if (typeof reply.text !== 'string' || reply.text.length > 120_000) {
        throw new Error('本地语音转写响应无效')
      }
      return reply.text
    },
    dispose,
  }
}
