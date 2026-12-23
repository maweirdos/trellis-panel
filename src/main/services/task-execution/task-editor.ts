import { dirname } from 'node:path'
import { clipboard, dialog, shell, type BrowserWindow } from 'electron'
import { fileVersion } from '@main/platform/files'
import {
  desktopEditorPreferenceFile,
  detectDesktopEditorCandidates,
  detectDesktopEditorsWithIcons,
  isPathInsideRoots,
  persistDesktopEditorPreference,
  resolveSavedDesktopEditor,
  validateDesktopEditorProgram,
  type ValidatedDesktopEditor,
} from '@main/services/desktop-editors'
import { checkedDirectory } from '@main/services/private-conversations/files'
import { workbenchLaunch } from '@main/services/project-workbench/desktop'
import { ipcFail, IpcErrorCode } from '@shared/ipc-errors'
import type { TaskEditorRequest, TaskEditorResponse } from '@shared/task-editor'
import type { TaskExecutionResult } from '@shared/task-execution-session'
import { resolveTaskMember } from './member-context'

type TaskMember = Awaited<ReturnType<typeof resolveTaskMember>>

function memberRoots(member: TaskMember): readonly string[] {
  return [member.projectRoot, member.taskRoot, member.originalRoot, member.root]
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
    const excluded = memberRoots(member)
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

    const file = desktopEditorPreferenceFile()
    if (isPathInsideRoots(file, excluded)) return ipcFail(IpcErrorCode.Denied, '本机 IDE 配置与工程目录重叠，请检查目录设置。')

    if (input.action === 'detect') {
      const detected = await detectDesktopEditorsWithIcons(excluded, member.root)
      assertWindow()
      return { ok: true, data: { status: 'detected', saved: detected.saved, candidates: [...detected.candidates] } }
    }

    const revision = fileVersion(file)
    let program: ValidatedDesktopEditor | null = null

    if (input.executable) {
      try {
        program = validateDesktopEditorProgram(input.executable, excluded)
      } catch {
        return ipcFail(IpcErrorCode.Denied, '请选择工程目录外的本机 IDE 启动程序，例如 IDEA 或 VS Code。')
      }
      persistDesktopEditorPreference(program, file)
      if (input.action === 'choose') {
        return { ok: true, data: { status: 'configured', editor: program.name } }
      }
    } else if (input.action === 'choose') {
      const extension = process.platform === 'win32' ? 'exe' : process.platform === 'darwin' ? 'app' : '*'
      const selection = await dialog.showOpenDialog(window, {
        title: '选择本机默认 IDE',
        buttonLabel: '设为默认 IDE',
        properties: ['openFile'],
        filters: [{ name: '本机 IDE 程序', extensions: [extension] }],
      })
      if (selection.canceled || !selection.filePaths.length) return { ok: true, data: { status: 'canceled' } }
      await member.assertCurrent()
      assertWindow()
      if (fileVersion(file) !== revision) return ipcFail(IpcErrorCode.Conflict, '默认 IDE 已更改，请重新选择。')
      try {
        program = validateDesktopEditorProgram(selection.filePaths[0], excluded)
      } catch {
        return ipcFail(IpcErrorCode.Denied, '请选择工程目录外的本机 IDE 启动程序，例如 IDEA 或 VS Code。')
      }
      persistDesktopEditorPreference(program, file)
      return { ok: true, data: { status: 'configured', editor: program.name } }
    } else {
      program = await resolveSavedDesktopEditor(excluded, member.root, file)
      if (!program) {
        const candidates = await detectDesktopEditorCandidates(excluded, member.root)
        assertWindow()
        if (candidates.length > 0) {
          try {
            program = validateDesktopEditorProgram(candidates[0].executable, excluded)
            persistDesktopEditorPreference(program, file)
          } catch {
            program = null
          }
        }
      }
      if (!program) {
        const extension = process.platform === 'win32' ? 'exe' : process.platform === 'darwin' ? 'app' : '*'
        const selection = await dialog.showOpenDialog(window, {
          title: `选择本机默认 IDE 并打开${directory}`,
          buttonLabel: '设为默认并打开',
          properties: ['openFile'],
          filters: [{ name: '本机 IDE 程序', extensions: [extension] }],
        })
        if (selection.canceled || !selection.filePaths.length) return { ok: true, data: { status: 'canceled' } }
        await member.assertCurrent()
        assertWindow()
        try {
          program = validateDesktopEditorProgram(selection.filePaths[0], excluded)
        } catch {
          return ipcFail(IpcErrorCode.Denied, '请选择工程目录外的本机 IDE 启动程序，例如 IDEA 或 VS Code。')
        }
        persistDesktopEditorPreference(program, file)
      }
    }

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
