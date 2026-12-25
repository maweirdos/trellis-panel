import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathKey } from '@main/services/private-conversations/files'

const POOL_DIR_NAME = '.pool'
const MAX_POOLED_REPOS = 4
const SLOT_MAX_AGE_MS = 12 * 60 * 60 * 1000
const WARM_DELAY_MS = 1_500
const SHA_RE = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/

export interface PoolGitOps {
  execGitText(
    args: readonly string[],
    options: { cwd: string; timeoutMs?: number },
  ): Promise<{ stdout: string; stderr: string }>
  assertSafeRepoConfig(repoRoot: string): void
  assertPathContainedInDir(targetPath: string, containerDir: string): string
  unlinkManagedDependencyLinks(dirPath: string): void
}

interface PoolSlot {
  readonly repoKey: string
  readonly repoRoot: string
  readonly repoIdentity: string
  readonly slotPath: string
  readonly sha: string
  readonly createdAt: number
  lastUsedAt: number
}

function repoPoolHash(repoRoot: string): string {
  return createHash('sha256').update(pathKey(repoRoot), 'utf8').digest('hex').slice(0, 12)
}

/**
 * 零子进程校验预热槽位的 HEAD commit 是否严格等于 targetSha：
 * 读取 `<slot>/.git` 指针 -> 读取 `<gitdir>/HEAD`，全链路纯内存读取 (< 0.5ms)。
 */
function readDetachedSlotHeadSha(slotPath: string): string | null {
  try {
    const dotGit = join(slotPath, '.git')
    const stat = lstatSync(dotGit)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 4096) return null
    const pointer = readFileSync(dotGit, 'utf8').trim()
    const match = /^gitdir:\s*(.+)$/i.exec(pointer)
    if (!match?.[1]) return null
    const gitDir = resolve(slotPath, match[1].trim())
    const headPath = join(gitDir, 'HEAD')
    const headStat = lstatSync(headPath)
    if (headStat.isSymbolicLink() || !headStat.isFile() || headStat.size > 512) return null
    const head = readFileSync(headPath, 'utf8').trim()
    return SHA_RE.test(head) ? head : null
  } catch {
    return null
  }
}

/**
 * Windows 友好型每仓库单槽位预热工作树池（存放于 `<worktrees>/.pool/<repoHash>/slot-*`）。
 *
 * 设计约束（经 Windows NTFS + Defender 实测验证）：
 * - 仅在 `slot.sha === targetSha` 时执行零工作区文件 I/O 认领：
 *   `git worktree move`（同卷原子改名）+ `git branch --no-track` + `git symbolic-ref HEAD`，耗时 ~150ms；
 * - 若目标 commit 已前进，绝不在槽位内执行 `git checkout`（Windows 下移动/切换会触发杀软全量重扫），
 *   而是直接返回 false 让调用方走冷创建，同时后台异步回收旧槽位并按新 commit 补温。
 */
export class WorktreePool {
  private readonly slots = new Map<string, PoolSlot>()
  private readonly warming = new Map<string, Promise<void>>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly claiming = new Set<string>()
  private disposed = false

  constructor(private readonly ops: PoolGitOps) {}

  async claimExactSlot(params: {
    repoRoot: string
    repoIdentity: string
    targetSha: string
    destPath: string
    branchName: string
    containerRealPath: string
  }): Promise<boolean> {
    if (this.disposed) return false
    const key = pathKey(params.repoRoot)
    if (this.claiming.has(key)) return false

    const slot = this.slots.get(key)
    if (!slot) return false

    // 若槽位过期、身份变化或 commit 不一致，放弃认领并异步回收，避免触发 Windows 慢速 checkout
    if (
      slot.sha !== params.targetSha ||
      slot.repoIdentity !== params.repoIdentity ||
      Date.now() - slot.createdAt > SLOT_MAX_AGE_MS
    ) {
      this.slots.delete(key)
      void this.destroySlot(slot, params.containerRealPath)
      return false
    }

    this.slots.delete(key)
    this.claiming.add(key)
    let movedToDest = false
    let branchCreated = false
    try {
      if (!existsSync(slot.slotPath) || readDetachedSlotHeadSha(slot.slotPath) !== params.targetSha) {
        void this.destroySlot(slot, params.containerRealPath)
        return false
      }
      const poolRoot = join(params.containerRealPath, POOL_DIR_NAME)
      this.ops.assertPathContainedInDir(slot.slotPath, poolRoot)
      mkdirSync(dirname(params.destPath), { recursive: true })

      await this.ops.execGitText(['worktree', 'move', slot.slotPath, params.destPath], {
        cwd: params.repoRoot,
      })
      movedToDest = true

      await this.ops.execGitText(['branch', '--no-track', params.branchName, params.targetSha], {
        cwd: params.destPath,
      })
      branchCreated = true

      await this.ops.execGitText(['symbolic-ref', 'HEAD', `refs/heads/${params.branchName}`], {
        cwd: params.destPath,
      })

      if (!existsSync(join(params.destPath, '.git'))) {
        throw new Error('认领后的预热工作树缺少 Git 元数据')
      }
      return true
    } catch {
      // 认领任一步骤失败均做干净回滚，交回调用方走标准冷创建
      if (movedToDest && existsSync(params.destPath)) {
        try {
          this.ops.unlinkManagedDependencyLinks(params.destPath)
          await this.ops.execGitText(['worktree', 'remove', '--force', params.destPath], {
            cwd: params.repoRoot,
          })
        } catch {
          try {
            rmSync(params.destPath, { recursive: true, force: true })
          } catch {
            // 忽略兜底清理失败
          }
        }
      } else if (existsSync(slot.slotPath)) {
        void this.destroySlot(slot, params.containerRealPath)
      }
      if (branchCreated) {
        await this.ops.execGitText(['branch', '-D', params.branchName], { cwd: params.repoRoot }).catch(() => undefined)
      }
      await this.ops.execGitText(['worktree', 'prune'], { cwd: params.repoRoot }).catch(() => undefined)
      return false
    } finally {
      this.claiming.delete(key)
    }
  }

  scheduleWarm(params: {
    repoRoot: string
    repoIdentity: string
    targetSha: string
    containerRealPath: string
    delayMs?: number
  }): void {
    if (this.disposed || !SHA_RE.test(params.targetSha)) return
    const key = pathKey(params.repoRoot)
    const existing = this.slots.get(key)
    if (existing && existing.sha === params.targetSha && existing.repoIdentity === params.repoIdentity && existsSync(existing.slotPath)) {
      existing.lastUsedAt = Date.now()
      return
    }
    if (this.warming.has(key)) return

    const prevTimer = this.timers.get(key)
    if (prevTimer) clearTimeout(prevTimer)

    const timer = setTimeout(() => {
      this.timers.delete(key)
      void this.warmNow(params)
    }, params.delayMs ?? WARM_DELAY_MS)
    timer.unref?.()
    this.timers.set(key, timer)
  }

  private async warmNow(params: {
    repoRoot: string
    repoIdentity: string
    targetSha: string
    containerRealPath: string
  }): Promise<void> {
    if (this.disposed) return
    const key = pathKey(params.repoRoot)
    if (this.warming.has(key) || this.claiming.has(key)) return
    const existing = this.slots.get(key)
    if (existing && existing.sha === params.targetSha && existing.repoIdentity === params.repoIdentity && existsSync(existing.slotPath)) {
      existing.lastUsedAt = Date.now()
      return
    }

    const task = (async () => {
      try {
        if (!existsSync(params.repoRoot)) return
        this.ops.assertSafeRepoConfig(params.repoRoot)

        // 先回收该仓库的过期槽位
        if (existing) {
          this.slots.delete(key)
          await this.destroySlot(existing, params.containerRealPath)
        }

        // 超出上限时按 LRU 淘汰最久未使用的仓库槽位
        while (this.slots.size >= MAX_POOLED_REPOS) {
          let oldest: PoolSlot | undefined
          for (const candidate of this.slots.values()) {
            if (!oldest || candidate.lastUsedAt < oldest.lastUsedAt) {
              oldest = candidate
            }
          }
          if (!oldest) break
          this.slots.delete(oldest.repoKey)
          await this.destroySlot(oldest, params.containerRealPath)
        }

        if (this.disposed) return
        const poolRepoDir = join(params.containerRealPath, POOL_DIR_NAME, repoPoolHash(params.repoRoot))
        mkdirSync(poolRepoDir, { recursive: true })
        const slotPath = join(poolRepoDir, `slot-${Date.now().toString(36)}`)

        await this.ops.execGitText(
          ['-c', 'checkout.workers=0', 'worktree', 'add', '--detach', slotPath, params.targetSha],
          { cwd: params.repoRoot },
        )

        const slot: PoolSlot = {
          repoKey: key,
          repoRoot: params.repoRoot,
          repoIdentity: params.repoIdentity,
          slotPath,
          sha: params.targetSha,
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
        }

        if (this.disposed) {
          await this.destroySlot(slot, params.containerRealPath)
          return
        }
        this.slots.set(key, slot)
      } catch {
        // 预热失败静默降级，绝不影响主流程
      }
    })().finally(() => {
      if (this.warming.get(key) === task) {
        this.warming.delete(key)
      }
    })

    this.warming.set(key, task)
    await task
  }

  private async destroySlot(slot: PoolSlot, containerRealPath: string): Promise<void> {
    if (!existsSync(slot.slotPath)) {
      await this.ops.execGitText(['worktree', 'prune'], { cwd: slot.repoRoot }).catch(() => undefined)
      return
    }
    try {
      const poolRoot = join(containerRealPath, POOL_DIR_NAME)
      const safeSlot = this.ops.assertPathContainedInDir(slot.slotPath, poolRoot)
      this.ops.unlinkManagedDependencyLinks(safeSlot)
      await this.ops.execGitText(['worktree', 'remove', '--force', safeSlot], {
        cwd: slot.repoRoot,
      }).catch(() => {
        try {
          rmSync(safeSlot, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 })
        } catch {
          // 忽略残留，下次启动由 pruneStalePoolDirs 清理
        }
      })
      await this.ops.execGitText(['worktree', 'prune'], { cwd: slot.repoRoot }).catch(() => undefined)
    } catch {
      // 忽略回收异常
    }
  }

  /**
   * 启动或周期维护时清理 `.pool` 中未被当前进程持有的历史遗留预热目录。
   */
  pruneStalePoolDirs(containerRealPath: string): void {
    const poolRoot = join(containerRealPath, POOL_DIR_NAME)
    if (!existsSync(poolRoot)) return
    const activePaths = new Set<string>()
    for (const slot of this.slots.values()) {
      activePaths.add(pathKey(slot.slotPath))
    }
    try {
      for (const repoEntry of readdirSync(poolRoot, { withFileTypes: true })) {
        if (!repoEntry.isDirectory() || repoEntry.isSymbolicLink()) continue
        const repoDir = join(poolRoot, String(repoEntry.name))
        let remaining = 0
        for (const slotEntry of readdirSync(repoDir, { withFileTypes: true })) {
          const slotPath = join(repoDir, String(slotEntry.name))
          if (activePaths.has(pathKey(slotPath))) {
            remaining += 1
            continue
          }
          try {
            const safeSlot = this.ops.assertPathContainedInDir(slotPath, poolRoot)
            this.ops.unlinkManagedDependencyLinks(safeSlot)
            rmSync(safeSlot, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 })
          } catch {
            remaining += 1
          }
        }
        if (remaining === 0) {
          try {
            rmSync(repoDir, { recursive: true, force: true })
          } catch {
            // 忽略空目录清理失败
          }
        }
      }
    } catch {
      // 忽略扫描异常
    }
  }

  dispose(): void {
    this.disposed = true
    for (const timer of this.timers.values()) {
      clearTimeout(timer)
    }
    this.timers.clear()
  }
}
