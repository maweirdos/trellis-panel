import { execFile } from 'node:child_process'
import { mkdirSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { fileStamp, findExecutable } from '@main/services/acp/builtin-executables'
import { resolveClaudeSdkExecutablePath } from '@main/services/conversation/providers/claude/config'
import { resolveCodexCommand } from '@main/services/conversation/providers/codex/config'
import { assertDirectories, boundedEntries, captureDirectory, captureDirectoryTree, fileDigest, fileStat, publishPrivate, readPrivate } from '@main/services/workflow-cutover/files'
import { cutoverManifestDigest, WorkflowCutoverInstaller } from '@main/services/workflow-cutover/installer'
import { editorBridgeRequestSchema, type EditorBridgeRequest, type EditorBridgeStatus, type EditorProvider } from '@shared/editor-bridge'
import { taskInputCanonical } from '@shared/team-canonical'
import { editorCommandPath, editorProfileDirectory, editorProfileFiles, type EditorRuntime } from './editor-profile-files'
import { accessEndpointPath } from './endpoint'

const run = promisify(execFile)
const snapshotSchema = z.object({
  format: z.literal(1), provider: z.enum(['codex', 'claude']), version: z.string().max(100),
  installationId: z.string().uuid(), manifestDigest: z.string().regex(/^[a-f0-9]{64}$/), previewDigest: z.string().regex(/^[a-f0-9]{64}$/),
  state: z.enum(['installing', 'installed', 'disabling', 'disabled']), requestId: z.string().uuid(),
  python: z.string().min(1), executables: z.array(z.object({ path: z.string().min(1), stamp: z.string().min(1) }).strict()).min(2).max(4)
}).strict()
type Snapshot = z.infer<typeof snapshotSchema>
type Probe = (provider: EditorProvider) => Promise<EditorRuntime>
const probe: Probe = async provider => {
  const python = findExecutable(process.platform === 'win32' ? 'python.exe' : 'python3')
  if (!python) throw new Error('未找到 Python 3，请先安装可用于外部接入的 Python 3。')
  const launch = provider === 'codex'
    ? await resolveCodexCommand().catch(() => { throw new Error('未找到可用的 Codex CLI，请核对安装和启动路径。') })
    : { command: resolveClaudeSdkExecutablePath(process.env), args: [] }
  const args = provider === 'codex' ? launch.args.slice(0, -1) : []
  const options = { timeout: 8000, windowsHide: true, maxBuffer: 256 * 1024, encoding: 'utf8' as const }
  const checks = await Promise.allSettled([
    run(launch.command, [...args, '--version'], options), run(launch.command, [...args, '--help'], options),
    run(python, ['-I', '--version'], options),
  ])
  const [versionCheck, helpCheck, pythonCheck] = checks
  if (pythonCheck.status !== 'fulfilled' || !/^Python 3\./.test(pythonCheck.value.stdout)) throw new Error('无法核对 Python 3 版本。')
  if (versionCheck.status !== 'fulfilled' || helpCheck.status !== 'fulfilled') throw new Error('未能读取编辑器版本和启动参数。')
  const version = (provider === 'codex' ? /^codex-cli\s+(\d+\.\d+\.\d+)$/ : /^(\d+\.\d+\.\d+)\s+\(Claude Code\)$/)
    .exec(versionCheck.value.stdout.trim())?.[1]
  const help = helpCheck.value.stdout
  if (!version || (provider === 'codex' ? !help.includes('--config') || !/hook/i.test(help) : !help.includes('--settings') || !help.includes('--mcp-config'))) {
    throw new Error('当前编辑器版本或配置能力无法确认，请核对本机安装。')
  }
  return { provider, version, python: realpathSync.native(python), executable: realpathSync.native(launch.command), args }
}

/** Each provider owns an isolated launch profile and an append-only private installer journal. */
export class EditorInstallations {
  private readonly busy = new Set<EditorProvider>()
  private readonly observed = new Map<EditorProvider, Map<string, number>>()
  constructor(private readonly descriptor: () => string = accessEndpointPath, private readonly inspectRuntime: Probe = probe) {}

  private paths(provider: EditorProvider, create = false) {
    const descriptor = this.descriptor()
    const home = realpathSync.native(dirname(descriptor))
    const base = join(home, 'editor-bridge'), directory = join(base, provider)
    const root = join(directory, 'profile'), plans = join(directory, 'plans'), history = join(directory, 'history')
    const parents = captureDirectoryTree(home)
    for (const path of [base, directory, root, plans, history]) {
      if (!fileStat(path)) {
        if (!create) return null
        assertDirectories(parents)
        mkdirSync(path, { mode: 0o700 })
      }
      parents.push(captureDirectory(path))
    }
    const names = boundedEntries(history).filter(name => /^\d{6}\.json$/.test(name)).sort()
    if (names.some((name, i) => name !== `${String(i + 1).padStart(6, '0')}.json`)) throw new Error('编辑器安装记录不完整，请核对原配置。')
    const current = names.at(-1)
    const storage = captureDirectory(history)
    const record = current ? snapshotSchema.parse(JSON.parse(readPrivate(storage, current, 65536).bytes?.toString('utf8') ?? 'null')) : null
    if (record && record.provider !== provider) throw new Error('接入配置与引擎不一致。')
    const append = (next: Snapshot): void => {
      assertDirectories(parents)
      if (names.length >= 2000) throw new Error('编辑器安装记录已满。')
      const name = `${String(names.length + 1).padStart(6, '0')}.json`
      publishPrivate(storage, name, Buffer.from(taskInputCanonical(snapshotSchema.parse(next))))
      names.push(name)
    }
    return { descriptor, root, plans, parents, record, append }
  }

  private verify(provider: EditorProvider, installationId: string): Snapshot {
    const paths = this.paths(provider)
    const record = paths?.record
    if (!paths || !record || record.state !== 'installed' || record.installationId !== installationId) throw new Error('请重新启用原编辑器接入。')
    const installer = new WorkflowCutoverInstaller({ privateDirectory: paths.plans,
      validateAdmission: async () => { throw new Error('只读核对不能更改接入配置。') } })
    const status = installer.verifyInstalled(installationId)
    if (!status.localVerified || status.rootDirectory !== paths.root || status.manifestDigest !== record.manifestDigest
      || record.executables.some(item => fileStamp(item.path) !== item.stamp)) throw new Error('引擎或配置已变化，请重新核对。')
    return record
  }

  assertActive(provider: EditorProvider, installationId: string): void {
    this.verify(provider, installationId)
  }

  observe(provider: EditorProvider, installationId: string, event: string): void {
    this.verify(provider, installationId)
    const events = this.observed.get(provider) ?? new Map<string, number>()
    events.set(event, Date.now())
    this.observed.set(provider, events)
  }

  private status(provider: EditorProvider, connected: boolean): EditorBridgeStatus {
    const paths = this.paths(provider)
    const record = paths?.record
    const result: EditorBridgeStatus = { provider, connected, state: record?.state ?? 'disabled', callbacks: [] }
    if (!paths || !record || record.state === 'disabled') return result
    result.installationId = record.installationId
    result.version = record.version
    if (record.state === 'installing') result.previewDigest = record.previewDigest
    if (record.state !== 'installed') return result
    try {
      this.verify(provider, record.installationId)
      result.command = `${process.platform === 'win32' ? '& ' : ''}${editorCommandPath(record.python)} -I -X utf8 ${editorCommandPath(join(paths.root, editorProfileDirectory, 'start.py'))}`
      result.callbacks = [...this.observed.get(provider) ?? []].map(([event, at]) => ({ event, at }))
    } catch {
      result.state = 'conflict'
      result.problem = '接入文件或引擎已变化，请核对本机修改。'
    }
    return result
  }

  async handle(raw: EditorBridgeRequest, connected: boolean): Promise<EditorBridgeStatus> {
    const input = editorBridgeRequestSchema.parse(raw)
    const { provider } = input
    const status = this.status(provider, connected)
    if (input.action === 'status') return status
    if (this.busy.has(provider)) throw new Error('正在处理这个编辑器的配置，请稍后核对。')
    this.busy.add(provider)
    try {
      if (input.action !== 'disable' && status.state === 'installed') return status
      if (input.action !== 'disable' && !connected) throw new Error('请先在设置里启用本机接入服务。')
      if (input.action === 'disable' && status.state === 'disabled') return status
      const runtime = input.action === 'disable' ? null : await this.inspectRuntime(provider)
      const executables = runtime ? [runtime.python, runtime.executable, ...runtime.args].map(path => ({ path, stamp: fileStamp(path) })) : []
      const previewDigest = fileDigest(taskInputCanonical({ version: 2, runtime, executables, descriptor: this.descriptor() }))
      if (input.action === 'preview') {
        if (status.state !== 'disabled' && status.state !== 'installing') throw new Error('请先核对原安装或完成停用。')
        return { ...status, version: runtime?.version, previewDigest }
      }
      if (input.action === 'install' && (input.previewDigest !== previewDigest || !['installing', 'disabled'].includes(status.state))) {
        throw new Error('预览后引擎或配置已变化，请重新检测。')
      }
      const paths = this.paths(provider, input.action === 'install')
      if (!paths) throw new Error('原安装记录缺失，请核对本机配置。')
      const previous = paths.record
      const removing = input.action === 'disable'
      if (removing && (!previous || previous.installationId !== input.installationId)) throw new Error('原安装已变化，请重新核对。')
      if (!removing && previous?.state === 'installing' && previous.previewDigest !== previewDigest) throw new Error('原安装未完成，请先恢复原引擎版本。')
      const installationId = previous && previous.state !== 'disabled' ? previous.installationId : input.requestId
      const files = runtime ? editorProfileFiles(paths.root, paths.descriptor, installationId, runtime) : []
      const record: Snapshot = previous && previous.state !== 'disabled' ? previous : snapshotSchema.parse({
        format: 1, provider, state: 'installing', requestId: input.requestId, version: runtime?.version, python: runtime?.python,
        installationId, manifestDigest: cutoverManifestDigest(files), executables, previewDigest,
      })
      if (!removing && record.manifestDigest !== cutoverManifestDigest(files)) throw new Error('原连接器版本与当前计划不一致。')
      if (removing && record.state !== 'disabling') paths.append({ ...record, state: 'disabling', requestId: input.requestId })
      if (!removing && (!previous || previous.state === 'disabled')) paths.append(record)
      const installer = new WorkflowCutoverInstaller({ privateDirectory: paths.plans, validateAdmission: async request => {
        assertDirectories(paths.parents)
        if (request.rootDirectory !== paths.root || request.operationId !== installationId || request.manifestDigest !== record.manifestDigest
          || request.action === 'rollback' && !removing || request.action === 'install' && removing) throw new Error('原安装计划与本次请求不一致。')
      } })
      const staged = fileStat(join(paths.plans, installationId, 'plan.json'))
      if (!removing && !staged) await installer.stage({ operationId: installationId, rootDirectory: paths.root, files })
      if (!removing || staged) {
        await installer.recover(installationId)
        if (removing) {
          const removed = await installer.rollback(installationId)
          if (removed.phase !== 'rolled-back') throw new Error('接入文件已被修改，已保留本机内容，请核对差异。')
        } else {
          await installer.install(installationId)
          installer.verifyInstalled(installationId)
        }
      }
      this.observed.delete(provider)
      paths.append({ ...record, state: removing ? 'disabled' : 'installed', requestId: input.requestId })
      return this.status(provider, connected)
    } finally {
      this.busy.delete(provider)
    }
  }
}

export const editorInstallations = new EditorInstallations()
