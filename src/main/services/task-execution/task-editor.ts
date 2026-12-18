import { accessSync, constants, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { app, clipboard, dialog, shell, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { fileVersion, readBounded, writeAtomic } from '@main/platform/files'
import { profileDirectory, profilePaths, profileRoot } from '@main/platform/storage-paths'
import { checkedDirectory, pathKey } from '@main/services/private-conversations/files'
import { workbenchLaunch } from '@main/services/project-workbench/desktop'
import { ipcFail, IpcErrorCode } from '@shared/ipc-errors'
import type { TaskEditorRequest, TaskEditorResponse } from '@shared/task-editor'
import type { TaskExecutionResult } from '@shared/task-execution-session'
import { resolveTaskMember } from './member-context'

type TaskMember = Awaited<ReturnType<typeof resolveTaskMember>>
const preferenceSchema = z.strictObject({ executable: z.string().min(1).max(4096), version: z.string().min(1) })
const editorNames = new Map([
  ['idea', 'IntelliJ IDEA'], ['idea64', 'IntelliJ IDEA'],
  ['code', 'VS Code'], ['code - insiders', 'VS Code Insiders'], ['code-insiders', 'VS Code Insiders'],
  ['codium', 'VSCodium'], ['cursor', 'Cursor'], ['windsurf', 'Windsurf'],
  ['webstorm64', 'WebStorm'], ['pycharm64', 'PyCharm'], ['goland64', 'GoLand'],
  ['rider64', 'Rider'], ['clion64', 'CLion'], ['studio64', 'Android Studio'],
  ['devenv', 'Visual Studio'], ['zed', 'Zed'], ['sublime_text', 'Sublime Text'],
])

function preferenceFile(): string {
  const root = profileRoot(app)
  const paths = profilePaths(root, app.isPackaged ? 'production' : 'development')
  return join(profileDirectory(root, paths.state), 'task-editor.json')
}

function inProject(path: string, member: TaskMember): boolean {
  return [member.projectRoot, member.taskRoot, member.originalRoot, member.root].some(root => {
    const part = relative(root, path)
    return !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`)
  })
}

function editorName(executable: string): string | undefined {
  if (process.platform === 'darwin') {
    const bundle = executable.match(/\/(Visual Studio Code(?: - Insiders)?)\.app\/Contents\/MacOS\/Electron$/)
    if (bundle) return bundle[1]
  }
  const file = basename(executable).toLowerCase()
  if (process.platform !== 'win32') return editorNames.get(file)
  return file.endsWith('.exe') ? editorNames.get(file.slice(0, -4)) : undefined
}

function editorProgram(selected: string, member: TaskMember): { executable: string; version: string; name: string } {
  if (!isAbsolute(selected) || selected.length > 4096 || /[\0\r\n]/.test(selected) ||
    (process.platform === 'win32' && !/^[A-Za-z]:\\[^:]+$/.test(selected))) {
    throw new Error('请选择本机 IDE 安装目录中的程序。')
  }
  let candidate = selected
  if (process.platform === 'darwin' && selected.endsWith('.app')) {
    const binary = basename(selected).startsWith('Visual Studio Code') ? 'Electron' : 'idea'
    candidate = join(selected, 'Contents', 'MacOS', binary)
  }
  const executable = realpathSync.native(candidate)
  if (pathKey(executable) !== pathKey(candidate) || inProject(executable, member)) {
    throw new Error('请选择工程目录外的本机 IDE 程序。')
  }
  const name = editorName(executable)
  if (!name) throw new Error('请选择 IDEA、VS Code 等 IDE 的启动程序。')
  const version = fileVersion(executable)
  if (!version) throw new Error('找不到所选 IDE 程序。')
  accessSync(executable, constants.X_OK)
  return { executable, version, name }
}

export async function taskEditor(
  input: TaskEditorRequest,
  window: BrowserWindow,
  current: () => boolean,
): Promise<TaskExecutionResult<TaskEditorResponse>> {
  const assertWindow = (): void => {
    if (!current()) throw new Error('任务窗口已切换，请重新打开任务。')
  }
  try {
    assertWindow()
    const member = await resolveTaskMember(input.sessionId, input.memberKey, input.location, input.integrationId)
    await member.assertCurrent()
    assertWindow()
    const root = checkedDirectory(member.root)
    const directory = input.location === 'integration' ? '集成目录' : input.location === 'original' ? '原项目目录' : '任务目录'
    if (input.action === 'folder') {
      const error = await shell.openPath(root).catch(() => null)
      if (error !== '') return ipcFail(IpcErrorCode.Io, `系统无法打开${directory}，请复制路径后手动打开。`)
      return { ok: true, data: { status: 'folderOpened' } }
    }
    if (input.action === 'copy') {
      try {
        await clipboard.writeText(root)
        return { ok: true, data: { status: 'pathCopied' } }
      } catch {
        return ipcFail(IpcErrorCode.Io, '无法写入剪贴板，请重试。')
      }
    }

    const file = preferenceFile()
    if (inProject(file, member)) return ipcFail(IpcErrorCode.Denied, '本机 IDE 配置与工程目录重叠，请检查目录设置。')
    const revision = fileVersion(file)
    let program: ReturnType<typeof editorProgram>
    if (input.action === 'choose' || !revision) {
      const extension = process.platform === 'win32' ? 'exe' : process.platform === 'darwin' ? 'app' : '*'
      const selection = await dialog.showOpenDialog(window, {
        title: input.action === 'choose' ? '选择本机默认 IDE' : `选择本机默认 IDE 并打开${directory}`,
        buttonLabel: input.action === 'choose' ? '设为默认 IDE' : '设为默认并打开',
        properties: ['openFile'],
        filters: [{ name: '本机 IDE 程序', extensions: [extension] }],
      })
      if (selection.canceled || !selection.filePaths.length) return { ok: true, data: { status: 'canceled' } }
      await member.assertCurrent()
      assertWindow()
      if (fileVersion(file) !== revision) return ipcFail(IpcErrorCode.Conflict, '默认 IDE 已更改，请重新选择。')
      try {
        program = editorProgram(selection.filePaths[0], member)
      } catch {
        return ipcFail(IpcErrorCode.Denied, '请选择工程目录外的本机 IDE 启动程序，例如 IDEA 或 VS Code。')
      }
      const { executable, version } = program
      writeAtomic(file, JSON.stringify({ executable, version }), { retryWindowsRename: true })
      if (input.action === 'choose') return { ok: true, data: { status: 'configured', editor: program.name } }
    } else {
      try {
        const saved = preferenceSchema.parse(JSON.parse(readBounded(file, 32 * 1024)))
        program = editorProgram(saved.executable, member)
        if (program.version !== saved.version) throw new Error('IDE 程序已变化。')
      } catch {
        return ipcFail(IpcErrorCode.Unavailable, '默认 IDE 已变更或不可用，请在旁边的菜单中重新选择 IDE。')
      }
    }

    // Keep the project out of the executable search path. Only the verified directory is an argument.
    try {
      await workbenchLaunch(program.executable, [root], dirname(program.executable), () => {
        assertWindow()
        if (fileVersion(program.executable) !== program.version) throw new Error('IDE 程序已变化。')
      }, true)
    } catch {
      return ipcFail(IpcErrorCode.Unavailable, `无法启动 ${program.name}，请重新选择 IDE 或打开目录。`)
    }
    return { ok: true, data: { status: 'requested', editor: program.name } }
  } catch (error) {
    if (error instanceof Error && !('syscall' in error)) return ipcFail(IpcErrorCode.Conflict, error.message)
    return ipcFail(IpcErrorCode.Io, '无法访问任务目录或本机 IDE 配置，请检查文件权限。')
  }
}
