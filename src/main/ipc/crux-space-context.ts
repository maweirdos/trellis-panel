import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { dialog, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import {
  bindSpaceRepo,
  getActiveSpaceContext,
  getLocalAgentSlot,
  getSpaceRepoState,
  listAllSpaceRepoStates,
  listLocalAgentSlots,
  mapCodeResourceToLocalRepo,
  removeLocalAgentSlot,
  saveLocalAgentSlot,
  setActiveSpaceContext,
  setDefaultSpaceRepo,
  setSelectedSpaceRepo,
  unbindSpaceRepo
} from '@main/services/crux/space-context-store'
import { discoverLocalSkillsForSpace } from '@main/services/crux/space-skills-bridge'
import { captureAppWindowDocument } from '@main/services/window-navigation'
import { ipcInvoke } from '@shared/ipc-channels'
import { ipcFail, IpcErrorCode } from '@shared/ipc-errors'
import type { SpaceContextResult } from '@shared/space-context'
import type { WindowDeps } from './deps'
import { handle } from './registry'

const keyString = z.string().trim().min(1).max(256)
const pathString = z.string().trim().min(1).max(4096).refine((value) => !value.includes('\0'), '路径包含非法字符')

const spaceSelectorSchema = z.object({
  scopeKey: keyString,
  spaceId: keyString
}).strict()

const listAllReposSchema = z.object({
  scopeKey: keyString
}).strict()

const bindRepoSchema = z.object({
  scopeKey: keyString,
  spaceId: keyString,
  path: pathString,
  name: z.string().trim().min(1).max(300).optional(),
  defaultBranch: z.string().trim().min(1).max(256).optional(),
  codeResourceId: keyString.optional(),
  setAsDefault: z.boolean().optional()
}).strict()

const unbindRepoSchema = z.object({
  scopeKey: keyString,
  spaceId: keyString,
  repoPath: pathString
}).strict()

const setRepoSelectionSchema = z.object({
  scopeKey: keyString,
  spaceId: keyString,
  repoPath: pathString.nullable()
}).strict()

const mapCodeResourceSchema = z.object({
  scopeKey: keyString,
  spaceId: keyString,
  codeResourceId: keyString,
  localPath: pathString,
  name: z.string().trim().min(1).max(300).optional(),
  defaultBranch: z.string().trim().min(1).max(256).optional()
}).strict()

const pickAndBindRepoSchema = z.object({
  scopeKey: keyString,
  spaceId: keyString,
  codeResourceId: keyString.optional(),
  setAsDefault: z.boolean().optional()
}).strict()

const agentIdSchema = z.object({
  agentId: keyString
}).strict()

const saveAgentSlotSchema = z.object({
  agentId: keyString,
  runtimeKind: z.enum(['codex', 'claudeCode', 'pi', 'opencode']).optional(),
  engineInstanceId: z.string().trim().min(1).max(128).optional(),
  model: z.string().trim().min(1).max(512).optional(),
  approvalMode: z.enum(['suggest', 'auto-edit', 'full-auto']).optional(),
  isolationMode: z.enum(['worktree', 'direct', 'managed']).optional(),
  workingDirectory: z.enum(['managed', 'repo']).optional(),
  localWorkdirPath: pathString.optional()
}).strict()

const setActiveSpaceSchema = z.object({
  scopeKey: keyString,
  spaceId: keyString.nullable()
}).strict()

function ipcOk<T>(data: T): SpaceContextResult<T> {
  return { ok: true, data }
}

function assertMainFrame(
  deps: WindowDeps,
  event: IpcMainInvokeEvent
): { ok: true; win: BrowserWindow } | { ok: false; result: SpaceContextResult<never> } {
  const win = deps.getMain()
  if (!win || win.isDestroyed()) {
    return { ok: false, result: ipcFail(IpcErrorCode.Denied, '主窗口不可用') }
  }
  const current = captureAppWindowDocument(win, event)
  if (
    event.sender !== win.webContents ||
    !event.senderFrame ||
    event.senderFrame.parent !== null ||
    event.senderFrame !== win.webContents.mainFrame ||
    !current
  ) {
    return {
      ok: false,
      result: ipcFail(IpcErrorCode.Denied, '仅允许应用主窗口调用空间上下文接口')
    }
  }
  return { ok: true, win }
}

function pathCompareKey(rawPath: string): string {
  const resolved = resolve(rawPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function assertDirectoryExists(rawPath: string): string {
  const resolved = resolve(rawPath.trim())
  if (!existsSync(resolved)) {
    throw Object.assign(new Error('所选目录不存在'), { ipcCode: IpcErrorCode.NotFound })
  }
  const stat = statSync(resolved)
  if (!stat.isDirectory()) {
    throw Object.assign(new Error('所选路径不是有效文件夹'), { ipcCode: IpcErrorCode.InvalidArg })
  }
  return resolved
}

function detectGitDefaultBranchFast(repoDir: string): string | undefined {
  try {
    const headPath = join(repoDir, '.git', 'HEAD')
    if (!existsSync(headPath)) return undefined
    const stat = statSync(headPath)
    if (!stat.isFile() || stat.size > 1024) return undefined
    const text = readFileSync(headPath, 'utf8').trim()
    const prefix = 'ref: refs/heads/'
    if (text.startsWith(prefix)) {
      const branch = text.slice(prefix.length).trim()
      return branch || undefined
    }
    return undefined
  } catch {
    return undefined
  }
}

async function runGuarded<T>(action: () => Promise<T> | T): Promise<SpaceContextResult<T>> {
  try {
    return ipcOk(await action())
  } catch (error) {
    if (error instanceof z.ZodError) {
      return ipcFail(IpcErrorCode.InvalidArg, error.issues[0]?.message ?? '空间上下文参数无效')
    }
    const ipcCode =
      error && typeof error === 'object' && 'ipcCode' in error && typeof (error as { ipcCode?: unknown }).ipcCode === 'string'
        ? (error as { ipcCode: IpcErrorCode }).ipcCode
        : IpcErrorCode.Unknown
    const message = error instanceof Error ? error.message : '空间上下文操作失败'
    return ipcFail(ipcCode, message)
  }
}

export function registerCruxSpaceContextIpc(deps: WindowDeps): void {
  handle(ipcInvoke.cruxSpaceContext.getRepos, async (event, raw: unknown) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    return runGuarded(() => {
      const input = spaceSelectorSchema.parse(raw)
      return getSpaceRepoState(input.scopeKey, input.spaceId)
    })
  })

  handle(ipcInvoke.cruxSpaceContext.listAllRepos, async (event, raw: unknown) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    return runGuarded(() => {
      const input = listAllReposSchema.parse(raw)
      return listAllSpaceRepoStates(input.scopeKey)
    })
  })

  handle(ipcInvoke.cruxSpaceContext.bindRepo, async (event, raw: unknown) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    return runGuarded(() => {
      const input = bindRepoSchema.parse(raw)
      const verifiedPath = assertDirectoryExists(input.path)
      const defaultBranch = input.defaultBranch ?? detectGitDefaultBranchFast(verifiedPath)
      return bindSpaceRepo({
        ...input,
        path: verifiedPath,
        ...(defaultBranch ? { defaultBranch } : {})
      })
    })
  })

  handle(ipcInvoke.cruxSpaceContext.unbindRepo, async (event, raw: unknown) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    return runGuarded(() => {
      const input = unbindRepoSchema.parse(raw)
      return unbindSpaceRepo(input)
    })
  })

  handle(ipcInvoke.cruxSpaceContext.setDefaultRepo, async (event, raw: unknown) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    return runGuarded(() => {
      const input = setRepoSelectionSchema.parse(raw)
      return setDefaultSpaceRepo(input)
    })
  })

  handle(ipcInvoke.cruxSpaceContext.setSelectedRepo, async (event, raw: unknown) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    return runGuarded(() => {
      const input = setRepoSelectionSchema.parse(raw)
      return setSelectedSpaceRepo(input)
    })
  })

  handle(ipcInvoke.cruxSpaceContext.mapCodeResource, async (event, raw: unknown) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    return runGuarded(() => {
      const input = mapCodeResourceSchema.parse(raw)
      const verifiedPath = assertDirectoryExists(input.localPath)
      const defaultBranch = input.defaultBranch ?? detectGitDefaultBranchFast(verifiedPath)
      return mapCodeResourceToLocalRepo({
        ...input,
        localPath: verifiedPath,
        ...(defaultBranch ? { defaultBranch } : {})
      })
    })
  })

  handle(ipcInvoke.cruxSpaceContext.pickAndBindRepo, async (event, raw: unknown) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    return runGuarded(async () => {
      const input = pickAndBindRepoSchema.parse(raw)
      const picked = await dialog.showOpenDialog(auth.win, {
        title: '选择空间绑定的本地仓库目录',
        properties: ['openDirectory']
      })
      if (picked.canceled || !picked.filePaths[0]) {
        return { canceled: true }
      }
      const verifiedPath = assertDirectoryExists(picked.filePaths[0])
      const defaultBranch = detectGitDefaultBranchFast(verifiedPath)
      const state = input.codeResourceId
        ? mapCodeResourceToLocalRepo({
            scopeKey: input.scopeKey,
            spaceId: input.spaceId,
            codeResourceId: input.codeResourceId,
            localPath: verifiedPath,
            ...(defaultBranch ? { defaultBranch } : {})
          })
        : bindSpaceRepo({
            scopeKey: input.scopeKey,
            spaceId: input.spaceId,
            path: verifiedPath,
            ...(defaultBranch ? { defaultBranch } : {}),
            setAsDefault: input.setAsDefault
          })
      const finalState = input.codeResourceId && input.setAsDefault
        ? setDefaultSpaceRepo({ scopeKey: input.scopeKey, spaceId: input.spaceId, repoPath: verifiedPath })
        : state
      const verifiedKey = pathCompareKey(verifiedPath)
      const matched = finalState.repos.find((item) => pathCompareKey(item.path) === verifiedKey)
      return {
        canceled: false,
        repoPath: matched?.path ?? verifiedPath,
        state: finalState
      }
    })
  })

  handle(ipcInvoke.cruxSpaceContext.getAgentSlot, async (event, raw: unknown) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    return runGuarded(() => {
      const input = agentIdSchema.parse(raw)
      return getLocalAgentSlot(input.agentId)
    })
  })

  handle(ipcInvoke.cruxSpaceContext.listAgentSlots, async (event) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    return runGuarded(() => listLocalAgentSlots())
  })

  handle(ipcInvoke.cruxSpaceContext.saveAgentSlot, async (event, raw: unknown) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    return runGuarded(() => {
      const input = saveAgentSlotSchema.parse(raw)
      return saveLocalAgentSlot(input)
    })
  })

  handle(ipcInvoke.cruxSpaceContext.removeAgentSlot, async (event, raw: unknown) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    return runGuarded(() => {
      const input = agentIdSchema.parse(raw)
      return { removed: removeLocalAgentSlot(input.agentId) }
    })
  })

  handle(ipcInvoke.cruxSpaceContext.getActiveSpace, async (event) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    return runGuarded(() => getActiveSpaceContext())
  })

  handle(ipcInvoke.cruxSpaceContext.setActiveSpace, async (event, raw: unknown) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    return runGuarded(() => {
      const input = setActiveSpaceSchema.parse(raw)
      return setActiveSpaceContext(input.scopeKey, input.spaceId)
    })
  })

  handle(ipcInvoke.cruxSpaceContext.discoverLocalSkills, async (event, raw: unknown) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    return runGuarded(() => {
      const input = spaceSelectorSchema.parse(raw)
      return discoverLocalSkillsForSpace(input)
    })
  })
}
