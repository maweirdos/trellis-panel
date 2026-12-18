import { existsSync, lstatSync } from 'node:fs'
import { readBounded, writeAtomic } from '@main/platform/files'
import { IntegrationError } from '@main/services/integrations/types'
import { gitlabWorkspaceFile } from '@main/services/integrations/workspace-state'
import { gitlabStateSchema, type GitlabState } from './types'

const EMPTY_GITLAB_STATE: GitlabState = { version: 1, bindings: [], accounts: [], permissions: [], previews: [], baselines: [], conflicts: [], effects: [], hookEvents: [], notes: [], failures: [], intents: [] }

/** Construct only in the leased daemon composition, under its protected directory.
 * The supplied fence is mandatory on reads and writes, including after awaits. */
export class GitlabWorkspaceRepository {
  private readonly path: string
  private cached: { stamp: string; state: GitlabState } | undefined
  constructor(daemonDirectory: string, private readonly assertOwner: () => void) { this.path = gitlabWorkspaceFile(daemonDirectory) }
  /** 只读高速读取：基于文件元数据指纹复用已校验状态，避免每秒轮询重复读盘、JSON.parse 与 Zod 校验。 */
  peek(): Readonly<GitlabState> {
    this.assertOwner()
    if (!existsSync(this.path)) {
      this.cached = undefined
      return EMPTY_GITLAB_STATE
    }
    try {
      const entry = lstatSync(this.path)
      if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('Invalid state file')
      const stamp = `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeMs}:${entry.ctimeMs}`
      if (this.cached?.stamp === stamp) return this.cached.state
      const state = gitlabStateSchema.parse(JSON.parse(readBounded(this.path, 16 * 1024 * 1024)))
      const after = lstatSync(this.path)
      if (`${after.dev}:${after.ino}:${after.size}:${after.mtimeMs}:${after.ctimeMs}` === stamp) {
        this.cached = { stamp, state }
      } else {
        this.cached = undefined
      }
      return state
    } catch {
      this.cached = undefined
      throw new IntegrationError('GitLab 工作区状态损坏或版本不兼容，已保留原文件', 'io')
    }
  }
  read(): GitlabState {
    return structuredClone(this.peek())
  }
  change<T>(mutate: (state: GitlabState) => T): T {
    const state = this.read()
    const result = mutate(state)
    const next = gitlabStateSchema.parse(state)
    const text = JSON.stringify(next)
    if (Buffer.byteLength(text) > 16 * 1024 * 1024) throw new IntegrationError('GitLab 工作区容量已达上限，请处理历史记录', 'io')
    this.assertOwner()
    writeAtomic(this.path, text)
    try {
      const entry = lstatSync(this.path)
      this.cached = { stamp: `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeMs}:${entry.ctimeMs}`, state: next }
    } catch {
      this.cached = undefined
    }
    return result
  }
}
