import { writeFileSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { clipboard } from 'electron'
import { broadcastToWindows } from '@main/services/bridge'
import { runReadonlyReview, runPlannerDispatch, abortDispatch } from '@main/services/channel-dispatch'
import { buildHandoffPackage, readPrdContent } from '@main/services/handoff'
import { jiraConfig } from '@main/services/integrations/legacy'
import { resolveBinding, requireProject } from '@main/services/integrations/service'
import { jiraInstanceIdFor } from '@main/services/jira-instance'
import { createOrOpenTaskFromJira } from '@main/services/local-task'
import { runTaskSubtaskCli } from '@main/services/local-task/cli-runner'
import { updateTaskRecordAt } from '@main/services/scan'
import { getSettings } from '@main/services/store'
import {
  getProjectRoot,
  getSnapshot,
  findTask,
  sendSnapshot,
  sendTaskSnapshot,
  createTaskRecord,
  deleteTaskRecord,
  slugifyTitle,
  markPanelWrite
} from '@main/state'
import { errorText, errorMessage } from '@shared/errors'
import { bindingRequestSchema } from '@shared/integrations'
import { ipcInvoke, ipcEvent } from '@shared/ipc-channels'
import { IpcErrorCode, ipcFail, noProject } from '@shared/ipc-errors'
import { handle } from './registry'

/* R0（09-30-r0-trusted-boundary）：task:archive 直写归档（renameSync + 补写 completedAt）
 * 已停用。归档收归外部 项目工作流（task.py archive，含记账提交与 after_archive hook）；
 * 面板侧的归档能力将随 T4 派单扩展另行设计。WeKnora 归档沉淀一并停用，待归档能力
 * 重设计时接在官方归档路径之后。 */

const isConflict = (e: unknown): boolean =>
  typeof e === 'object' && e !== null && 'conflict' in e && Boolean((e as { conflict?: unknown }).conflict)

export function registerTasksIpc(): void {
  handle(ipcInvoke.task.update, (_e, taskDir: string, patch: Record<string, unknown>, expectedMtime?: number) => {
    const root = getProjectRoot()
    if (!root) return noProject()
    try {
      const res = updateTaskRecordAt(root, taskDir, patch, expectedMtime)
      const file = join(resolve(taskDir), 'task.json')
      markPanelWrite(file)
      sendTaskSnapshot(file)
      return { ok: true, ignored: res.ignored }
    } catch (e) {
      const msg = errorMessage(e)
      if (isConflict(e)) return ipcFail(IpcErrorCode.Conflict, msg ?? '任务已被外部修改', { conflict: true })
      return ipcFail(IpcErrorCode.Io, msg ?? '写入 task.json 失败')
    }
  })

  /** FR：从剪贴板解析任务（显式动作，非自动跳转）。接受 .trellis/tasks 下的
   *  绝对/相对路径或裸任务目录名；返回归一化 dirName 与归档标志。 */
  handle(ipcInvoke.task.resolveClipboardTask, async () => {
    const snap = getSnapshot()
    if (!snap) return noProject()
    let raw = ''
    try {
      raw = (await clipboard.readText()).trim()
    } catch {
      return ipcFail(IpcErrorCode.Io, '读取剪贴板失败')
    }
    if (!raw) return ipcFail(IpcErrorCode.InvalidArg, '剪贴板为空')
    raw = raw.replace(/^["']|["']$/g, '').replace(/[\\/]+$/, '')
    // 审阅修复#5：带路径分隔符的内容只做 resolve 精确匹配（防其他项目同名
    // 任务目录 basename 误命中）；仅裸目录名才按 dirName 匹配。
    const root = getProjectRoot()
    const hasSep = /[\\/]/.test(raw)
    for (const list of [snap.tasks, snap.archived] as const) {
      const hit = list.find((t) => {
        if (hasSep) {
          if (!root) return false
          try {
            return resolve(raw) === resolve(t.path)
          } catch {
            return false
          }
        }
        return t.dirName === raw
      })
      if (hit) return { ok: true as const, dirName: hit.dirName, archived: hit.archived }
    }
    return ipcFail(IpcErrorCode.NotFound, `剪贴板内容不是本项目的任务：${raw.slice(0, 120)}`)
  })

  handle(ipcInvoke.task.delete, (_e, taskDir: string, expectedMtime?: number) => deleteTaskRecord(taskDir, expectedMtime))

  /**
   * G4：Jira → 本地任务统一走 LocalTaskService（design §7.2 单一创建器）：
   * task.py create --no-start + --meta 扁平恢复标识 + 最小 PRD 来源草稿；
   * 重复点击默认打开已有任务；显式 allowAdditional 才产生一单多任务新增序号。
   * 兼容旧入参（dirName/title/description/jiraKey/jiraUrl），新增 issueId/
   * fullDescription/updatedAtMs/allowAdditional（UI 第二片接入）。
   */
  handle(ipcInvoke.task.createFromJira, async (_e, input) => {
    const root = getProjectRoot()
    if (!root) return noProject()
    let jira = getSettings().jira
    let jiraInstanceId = jiraInstanceIdFor(jira.baseUrl, jira.user)
    const raw = (input ?? {}) as Record<string, unknown>
    if (raw.integration !== undefined) {
      const parsed = bindingRequestSchema.safeParse(raw.integration)
      if (!parsed.success) return ipcFail(IpcErrorCode.InvalidArg, 'Jira 绑定参数无效')
      try {
        const resolved = resolveBinding(parsed.data)
        if (resolved.connection.public.providerId !== 'jira') return ipcFail(IpcErrorCode.InvalidArg, '此绑定不是 Jira 来源')
        jira = jiraConfig(resolved.connection)
        jiraInstanceId = resolved.connection.instanceId
        requireProject(parsed.data.expectedRoot)
      } catch { return ipcFail(IpcErrorCode.Conflict, 'Jira 绑定或当前项目已变化，请刷新后重试') }
    }
    const issueKey = String(raw.jiraKey ?? '').trim()
    if (issueKey === '') return ipcFail(IpcErrorCode.InvalidArg, '缺少 jiraKey')
    const issueIdRaw = raw.issueId
    const issueId =
      typeof issueIdRaw === 'number' && Number.isSafeInteger(issueIdRaw) && issueIdRaw > 0
        ? issueIdRaw
        : null
    const updatedAtRaw = raw.updatedAtMs
    const updatedAtMs =
      typeof updatedAtRaw === 'number' && Number.isSafeInteger(updatedAtRaw) && updatedAtRaw > 0 ? updatedAtRaw : null
    const fullDescription = typeof raw.fullDescription === 'string' ? raw.fullDescription : null
    const res = await createOrOpenTaskFromJira({
      root,
      instanceId: jiraInstanceId,
      issueKey,
      issueId,
      title: String(raw.title ?? `[${issueKey}]`),
      summaryDescription: String(raw.description ?? ''),
      description: fullDescription,
      url: String(raw.jiraUrl ?? ''),
      updatedAtMs,
      priority: (['P0', 'P1', 'P2', 'P3'] as const).includes(raw.priority as 'P0') ? (raw.priority as 'P0') : 'P2',
      assignee: String(raw.assignee ?? ''),
      slug: typeof raw.dirName === 'string' && raw.dirName.trim() !== '' ? slugifyTitle(raw.dirName) : undefined,
      allowAdditional: raw.allowAdditional === true,
      fetchedAtMs: Date.now()
    })
    if (!res.ok) {
      const code =
        res.code === 'invalid'
          ? IpcErrorCode.InvalidArg
          : res.code === 'conflict'
            ? IpcErrorCode.Conflict
            : IpcErrorCode.Io
      // serviceCode 透传服务侧分级（control_store/cli_failed/conflict/interrupted/…），供 UI 分级展示
      return ipcFail(code, res.error, { serviceCode: res.code })
    }
    if (res.created) sendSnapshot()
    return {
      ok: true as const,
      dirName: res.dirName,
      created: res.created,
      already: res.already,
      archived: res.archived,
      notes: res.notes
    }
  })

  handle(ipcInvoke.task.create, (_e, input: { title: string; description: string; priority: string }) => {
    const dirName = slugifyTitle(input.title)
    // 资料连续性（PF-07/B1）：原始问题随任务落盘为 prd.md 草稿，不留在界面输入框里
    const prd = [
      `# ${input.title}`,
      '',
      '> 来源：面板普通创建（原始描述，未经整理）',
      '',
      '## 原始描述',
      '',
      input.description.trim() || '（无）',
      ''
    ].join('\n')
    return createTaskRecord({
      dirName,
      title: input.title,
      description: input.description,
      status: 'planning',
      priority: input.priority || 'P2',
      assignee: getSnapshot()?.meta.developer ?? '',
      prdContent: prd
    })
  })

  /** T1：任务级分享深链（token 只在主进程拼装，渲染层不接触） */
  handle(ipcInvoke.task.buildTaskLink, (_e, dirName: string) => {
    const t = findTask(String(dirName))
    if (!t) return ipcFail(IpcErrorCode.NotFound, `任务不存在: ${dirName}`)
    const token = getSettings().bridgeToken
    return { ok: true as const, url: `crux://open-task?dir=${encodeURIComponent(t.path)}&t=${token}` }
  })

  /** 构建任务交接包（确定性文本；意图由渲染层选择，默认只核对与阅读） */
  handle(ipcInvoke.task.handoffBuild, async (_e, dirName: string, intent: string, includePrd: boolean) => {
    const root = getProjectRoot()
    if (!root) return noProject()
    const t = findTask(String(dirName))
    if (!t) return ipcFail(IpcErrorCode.NotFound, `任务不存在: ${dirName}`)
    const extra = includePrd ? { prdContent: readPrdContent(t.path) } : undefined
    return await buildHandoffPackage(root, t, String(intent ?? ''), extra)
  })

  /**
   * T2：上下文预期诊断——解析任务 jsonl 清单，按 hook 链默认上限
   * （单文件 32768B 截断留路径；累计 131072B 超出降级为索引行）给出
   * “预期注入行为”四档。措辞纪律：预期 ≠ 模型实际读过/遵守。
   */
  handle(ipcInvoke.task.contextExpect, (_e, dirName: string) => {
    const root = getProjectRoot()
    if (!root) return noProject()
    const t = findTask(String(dirName))
    if (!t) return ipcFail(IpcErrorCode.NotFound, `任务不存在: ${dirName}`)
    const analyze = (jsonlName: string) => {
      const entries: Array<{ file: string; reason: string; exists: boolean; size: number; verdict: string }> = []
      let lines: string[] = []
      try {
        lines = readFileSync(join(t.path, jsonlName), 'utf-8').split(/\r?\n/).filter((l) => l.trim())
      } catch {
        return { present: false, entries, totalBytes: 0 }
      }
      let cumulative = 0
      for (const line of lines) {
        let obj: { file?: unknown; reason?: unknown } = {}
        try {
          obj = JSON.parse(line)
        } catch {
          continue
        }
        const rel = typeof obj.file === 'string' ? obj.file : ''
        if (!rel) continue
        const abs = resolve(root, rel)
        let size = 0
        let exists = true
        try {
          size = statSync(abs).size
        } catch {
          exists = false
        }
        cumulative += size
        let verdict = 'full'
        if (!exists) verdict = 'missing'
        else if (size > 32768) verdict = 'truncate'
        else if (cumulative > 131072) verdict = 'index'
        entries.push({ file: rel, reason: typeof obj.reason === 'string' ? obj.reason : '', exists, size, verdict })
      }
      return { present: true, entries, totalBytes: cumulative }
    }
    return {
      ok: true as const,
      implement: analyze('implement.jsonl'),
      check: analyze('check.jsonl'),
      caps: { perFile: 32768, total: 131072 }
    }
  })

  /**
   * T4 能力验证：一键派 codex+read-only worker 只读审阅指定任务。
   * 阶段进度经 ipcEvent.dispatchPhase 广播；报告固定三段 Markdown。
   */
  handle(ipcInvoke.task.dispatchReview, async (_e, dirName: string) => {
    const root = getProjectRoot()
    if (!root) return noProject()
    const t = findTask(String(dirName))
    if (!t) return ipcFail(IpcErrorCode.NotFound, `任务不存在: ${dirName}`)
    const res = await runReadonlyReview(root, t, (phase) => {
      broadcastToWindows(ipcEvent.dispatchPhase, phase)
    })
    return res
  })

  /** T4 扩展：AI 起草任务——planner worker 在项目内走官方流程建任务写 PRD */
  handle(ipcInvoke.task.dispatchPlan, async (_e, input: { title: string; requirement: string }) => {
    const root = getProjectRoot()
    if (!root) return noProject()
    const title = String(input?.title ?? '').trim()
    const requirement = String(input?.requirement ?? '').trim()
    if (!title || !requirement) return ipcFail(IpcErrorCode.InvalidArg, '标题与需求都不能为空')
    const res = await runPlannerDispatch(root, { title, requirement }, (phase) => {
      broadcastToWindows(ipcEvent.dispatchPhase, phase)
    })
    // 起草产生的文件变化由 watcher 触发快照刷新；这里再主动刷一次确保新任务立即可见
    if (res.ok) sendSnapshot()
    return res
  })

  handle(ipcInvoke.task.dispatchAbort, () => {
    abortDispatch()
    return { ok: true }
  })

  /**
   * B3：父子关联走唯一权威路径 task.py add/remove-subtask（受控命令，实出
   * 退出码）；替代此前 peek 里只存在于视图层的伪造关联。成功后由快照刷新
   * 呈现真实 children/parent。
   */
  handle(ipcInvoke.task.linkSubtask, async (_e, parentDir: string, childDir: string, remove?: boolean) => {
    const root = getProjectRoot()
    if (!root) return noProject()
    const parent = findTask(String(parentDir))
    const child = findTask(String(childDir))
    if (!parent || !child) return ipcFail(IpcErrorCode.NotFound, '父任务或子任务不存在')
    const res = await runTaskSubtaskCli({ root }, parent.dirName, child.dirName, remove === true)
    if (res.code !== 0) {
      const reason = res.aborted ? '执行超时被终止（超时≠成功）' : res.failedToStart ? 'task.py 无法启动' : `退出码 ${res.code}`
      const detail = (res.stderr || res.stdout).trim().split('\n').slice(-3).join(' ').slice(0, 200)
      return ipcFail(IpcErrorCode.Io, `task.py ${remove ? 'remove-subtask' : 'add-subtask'} 失败（${reason}）${detail ? `：${detail}` : ''}`)
    }
    sendSnapshot()
    return { ok: true as const }
  })

  handle(ipcInvoke.task.writeArtifact, (_e, dirName: string, fileName: string, content: string) => {
    const root = getProjectRoot()
    if (!root) return noProject()
    const t = findTask(String(dirName))
    if (!t) return ipcFail(IpcErrorCode.NotFound, `任务不存在: ${dirName}`)
    const name = String(fileName ?? '').trim()
    // 允许中文等安全字符；仅禁止路径分隔符与 Windows 非法字符，防止逃出任务目录
    if (!name || /[\\/:*?"<>|\r\n]/.test(name) || !/\.(md|markdown|txt|yaml|yml|json)$/i.test(name)) {
      return ipcFail(IpcErrorCode.InvalidArg, '文件名不合法（仅允许 md/markdown/txt/yaml/yml/json，且不含路径分隔符）')
    }
    try {
      const p = join(t.path, name)
      writeFileSync(p, String(content ?? ''), 'utf-8')
      markPanelWrite(p)
      sendTaskSnapshot(p)
      return { ok: true, path: p }
    } catch (e) {
      return ipcFail(IpcErrorCode.Io, errorText(e, '写入失败'))
    }
  })
}
