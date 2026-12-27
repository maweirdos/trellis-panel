import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { IntegrationError } from '@main/services/integrations/types'
import type { IntegrationWorkPort } from '@main/services/integrations/work-ports'
import { dingExecutionSchema, dingInboxSchema, type DingAssistant, type DingInbox } from '@shared/dingtalk-integration'
import { isExplicitDingTalkPairingCommand, looksLikeDingTalkPairingAttempt, parseDingTalkPairingCode, type DingTalkPairingManager } from './pairing'
import type { DingTalkPorts } from './ports'
import { dingMessageSchema, digest, type DingState, type StoredInbox, type DingMessage } from './repository'
import { DingTalkRemoteError, type DingTalkRest } from './rest'
import { createDingTalkTasks } from './tasks'

type Command =
  | { kind: 'help' }
  | { kind: 'chat'; text: string }
  | { kind: 'create'; text: string; run: boolean }
  | { kind: 'query' | 'cancel' | 'execution'; receipt: string }
  | { kind: 'update'; receipt: string; priority: 'P0' | 'P1' | 'P2' | 'P3'; title: string }

const HELP_COMMAND_RE = /^(?:\/help|\/帮助|帮助|\?)$/iu
const OWNER_READONLY_QUERY_RE = /^(?:查看|查一下|帮我看看|总结|汇总|看看)?(?:今日摘要|今天卡点|卡点|待拍板|托管进度|任务进度|工作进度)/u
const OWNER_PREFLIGHT_RE = /^(?:预做|帮我预做|隔离预做|在副本里改|帮我在副本(?:里)?改)[:：\s]+(.+)$/su

const HELP_TEXT_ASSISTANT = [
  '可用指令：',
  '· 直接发消息：与本机 Crux AI 对话',
  '· /task create <内容>：在当前项目创建本地任务',
  '· /task query <回执ID>：查询任务状态',
  '· /task update <回执ID> <P0-P3> <标题>：更新任务标题与优先级',
  '· /agent run <内容>：创建任务并接入 Agent',
  '· /agent query <回执ID> / /agent cancel <回执ID>',
  '· 今日摘要 / 待拍板：查看工作摘要'
].join('\n')

const HELP_TEXT_PROFILE = [
  '可用指令：',
  '· 直接发消息：与本机 Crux AI 对话',
  '· /help：查看指令说明',
  '提示：在 Crux 打开本地项目并启用「项目任务助手」后，还可使用 /task create 与 /agent run 指令。'
].join('\n')

const AI_UNCONFIGURED_ASSISTANT_REPLY =
  '本机 Crux 尚未配置 AI 模型（可在「设置 → AI 模型」配置）。当前可直接使用 /task create <内容> 创建任务，或发送 /help 查看全部指令。'

const AI_UNCONFIGURED_PROFILE_REPLY =
  '本机 Crux 尚未配置 AI 模型（可在「设置 → AI 模型」配置）。配置完成后即可直接私聊对话；打开本地项目并启用任务助手后还可使用 /task create 创建任务。'

const AI_UNAVAILABLE_REPLY =
  'AI 回复暂时不可用，请稍后重试，或使用 /task create <内容> 创建任务。'

const MAX_EPHEMERAL_SEEN = 2000

function command(text: string): Command {
  const value = text.trim()
  if (!value) throw new IntegrationError('消息内容为空', 'invalid')
  if (HELP_COMMAND_RE.test(value)) return { kind: 'help' }
  const ref = /^\/(task query|agent query|agent cancel) ([0-9a-f-]{36})$/i.exec(value)
  if (ref) {
    return {
      kind: ref[1]?.toLowerCase() === 'task query' ? 'query' : ref[1]?.toLowerCase() === 'agent query' ? 'execution' : 'cancel',
      receipt: z.string().uuid().parse(ref[2])
    }
  }
  const update = /^\/task update ([0-9a-f-]{36}) (P[0-3]) ([\s\S]{1,500})$/.exec(value)
  if (update) {
    return {
      kind: 'update',
      receipt: z.string().uuid().parse(update[1]),
      priority: update[2] as 'P0' | 'P1' | 'P2' | 'P3',
      title: update[3]!.trim()
    }
  }
  const run = value.startsWith('/agent run ')
  const create = value.startsWith('/task create ')
  if (run || create) {
    const body = value.slice(run ? 11 : 13).trim()
    if (!body) throw new IntegrationError('任务内容为空', 'invalid')
    return { kind: 'create', text: body, run }
  }
  if (value.startsWith('/')) {
    throw new IntegrationError(
      '未知指令。支持 /help、/task create 内容、/task query 回执ID、/task update 回执ID P2 标题、/agent run 内容、/agent query 或 /agent cancel 回执ID',
      'invalid'
    )
  }
  return { kind: 'chat', text: value }
}

export function allowed(assistant: DingAssistant, message: DingMessage): boolean {
  return assistant.policy.allowedSenders.includes(message.senderStaffId) && (
    message.conversationType === '1'
      ? assistant.policy.allowDirect
      : assistant.policy.allowedGroups.includes(message.conversationId)
  )
}

export function createDingTalkInbox(
  ports: DingTalkPorts,
  remote: DingTalkRest,
  pairing: DingTalkPairingManager
) {
  const repository = ports.repository
  const tasks = createDingTalkTasks(ports.workspace.assertWorkspace.bind(ports.workspace))
  const active = new Map<string, Promise<unknown>>()
  const ephemeralSeen = new Set<string>()
  let closed = false

  function markEphemeralSeen(key: string): boolean {
    if (ephemeralSeen.has(key)) return false
    if (ephemeralSeen.size >= MAX_EPHEMERAL_SEEN) {
      const oldest = ephemeralSeen.keys().next().value
      if (oldest !== undefined) ephemeralSeen.delete(oldest)
    }
    ephemeralSeen.add(key)
    return true
  }

  function hasLiveWebhook(message: DingMessage): message is DingMessage & { sessionWebhook: string; sessionWebhookExpiredTime: number } {
    return Boolean(
      message.sessionWebhook &&
      message.sessionWebhookExpiredTime &&
      message.sessionWebhookExpiredTime > Date.now()
    )
  }

  function trackWork(key: string, work: Promise<unknown>): void {
    const wrapped = work.catch(() => undefined).finally(() => { active.delete(key) })
    active.set(key, wrapped)
  }

  function sendEphemeralReply(app: DingState['apps'][number], message: DingMessage, text: string): void {
    if (closed || !hasLiveWebhook(message)) return
    const key = `ephemeral-reply:${app.id}:${message.msgId}:${randomUUID()}`
    trackWork(key, remote.reply(app, message.sessionWebhook, text))
  }

  async function resolveAiReply(
    text: string,
    senderName: string | undefined,
    workspaceRoot: string | undefined
  ): Promise<{ state: 'completed' | 'failed'; detail: string; replyText: string }> {
    const unconfiguredText = workspaceRoot ? AI_UNCONFIGURED_ASSISTANT_REPLY : AI_UNCONFIGURED_PROFILE_REPLY
    if (!ports.chat) {
      return { state: 'completed', detail: '本机尚未配置 AI 模型，已回复使用指引', replyText: unconfiguredText }
    }
    try {
      const answer = (await ports.chat({
        text,
        senderName,
        workspaceRoot,
        signal: AbortSignal.timeout(60_000)
      })).trim()
      if (!answer) {
        return { state: 'failed', detail: 'AI 未返回有效回复', replyText: AI_UNAVAILABLE_REPLY }
      }
      const replyText = answer.slice(0, 3800)
      return { state: 'completed', detail: replyText.slice(0, 400), replyText }
    } catch (error) {
      if (error instanceof IntegrationError && error.kind === 'denied') {
        return { state: 'completed', detail: '本机尚未配置 AI 模型，已回复使用指引', replyText: unconfiguredText }
      }
      return { state: 'failed', detail: 'AI 回复暂时不可用', replyText: AI_UNAVAILABLE_REPLY }
    }
  }

  function row(id: string): StoredInbox {
    const result = repository.read().inbox.find(item => item.id === id)
    if (!result) throw new IntegrationError('钉钉消息回执不存在', 'conflict')
    return result
  }

  function publish(id: string, patch: Partial<DingInbox>): StoredInbox {
    const result = repository.change(state => {
      const found = state.inbox.find(item => item.id === id)
      if (!found) throw new IntegrationError('原消息回执不存在', 'conflict')
      Object.assign(found, patch)
      return found
    })
    ports.changed?.()
    return result
  }

  function assertAdmission(item: StoredInbox): DingAssistant {
    if (closed) throw new IntegrationError('钉钉接收器已停止新任务接入', 'denied')
    ports.workspace.assertWorkspace(item.workspace)
    const state = repository.read()
    const assistant = state.assistants.find(entry => entry.id === item.assistantId)
    const app = state.apps.find(entry => entry.id === item.appId)
    if (
      !assistant?.enabled ||
      assistant.revision !== item.assistantRevision ||
      assistant.appRevision !== item.appRevision ||
      app?.revision !== item.appRevision ||
      app.state !== 'credentials-verified' ||
      !allowed(assistant, item.message)
    ) {
      throw new IntegrationError('原助手配置、应用或权限已变更，停止新动作', 'denied')
    }
    return assistant
  }

  function handlePairingMessage(app: DingState['apps'][number], message: DingMessage): boolean {
    const ephemeralKey = `pair:${app.id}:${message.msgId}`
    if (!markEphemeralSeen(ephemeralKey)) return true

    const candidate = parseDingTalkPairingCode(message.text.content)
    if (candidate === null) {
      if (pairing.allowHint(`pair-fmt:${app.id}:${message.senderStaffId}`)) {
        sendEphemeralReply(app, message, '配对码格式无效，请发送「绑定 6位数字」完成绑定。')
      }
      return true
    }

    const session = pairing.verifyAndConsume(app.id, app.revision, candidate)
    if (!session) {
      pairing.recordFailedAttempt(app.id, app.revision)
      if (pairing.allowHint(`pair-bad:${app.id}:${message.senderStaffId}`)) {
        sendEphemeralReply(app, message, '配对码无效或已过期，请在 Crux 刷新配对码后重试。')
      }
      return true
    }

    const displayName = (message.senderNick?.trim() || message.senderStaffId).slice(0, 256)
    const unionId = (message.senderId?.trim() || message.senderStaffId).slice(0, 256)
    repository.change(next => {
      const currentApp = next.apps.find(
        item => item.id === app.id && item.revision === app.revision && item.state === 'credentials-verified'
      )
      if (!currentApp) throw new IntegrationError('原应用已变更或撤销', 'conflict')
      if (!currentApp.corpId && !currentApp.observedCorpId) {
        currentApp.observedCorpId = message.chatbotCorpId
      }
      const original = next.accounts.find(
        item => item.appId === currentApp.id && item.nativeSubject === session.nativeSubject
      )
      const storedAccount = {
        id: original?.id ?? randomUUID(),
        revision: (original?.revision ?? 0) + 1,
        appId: currentApp.id,
        appRevision: currentApp.revision,
        nativeSubject: session.nativeSubject,
        unionId,
        staffId: message.senderStaffId,
        corpId: message.chatbotCorpId,
        displayName,
        state: 'linked' as const,
        linkedAt: Date.now(),
        serviceBinding: 'stream:dm-pairing'
      }
      if (original) Object.assign(original, storedAccount)
      else next.accounts.push(storedAccount)

      for (const existingAssistant of next.assistants) {
        if (
          existingAssistant.appId === currentApp.id &&
          existingAssistant.appRevision === currentApp.revision &&
          !existingAssistant.policy.allowedSenders.includes(message.senderStaffId) &&
          existingAssistant.policy.allowedSenders.length < 100
        ) {
          existingAssistant.policy.allowedSenders.push(message.senderStaffId)
          existingAssistant.revision++
        }
      }
    })
    ports.changed?.()
    sendEphemeralReply(
      app,
      message,
      `已绑定本机 Crux（${displayName}）。现在可以直接发送消息对话，或发送 /help 查看任务与 Agent 指令。`
    )
    return true
  }

  function handleProfilePersonalDm(app: DingState['apps'][number], message: DingMessage): boolean {
    const ephemeralKey = `dm:${app.id}:${message.msgId}`
    if (!markEphemeralSeen(ephemeralKey)) return true
    const text = message.text.content.trim()
    if (!text) return true

    if (HELP_COMMAND_RE.test(text)) {
      sendEphemeralReply(app, message, HELP_TEXT_PROFILE)
      return true
    }
    if (/^\/(?:task|agent)\b/i.test(text)) {
      sendEphemeralReply(
        app,
        message,
        '当前尚未启用项目任务助手，请在 Crux「应用集成 → 钉钉」打开本地项目并一键启用助手后再使用任务与 Agent 指令。'
      )
      return true
    }
    if (text.startsWith('/')) {
      sendEphemeralReply(app, message, '未知指令，请发送 /help 查看可用指令，或直接发送消息与 AI 对话。')
      return true
    }
    if (!hasLiveWebhook(message)) return true

    const workKey = `profile-chat:${app.id}:${message.msgId}`
    trackWork(workKey, (async () => {
      const outcome = await resolveAiReply(text, message.senderNick, undefined)
      if (closed) return
      // Re-verify the app and linked account are still valid before replying.
      const latest = repository.read()
      const currentApp = latest.apps.find(
        item => item.id === app.id && item.revision === app.revision && item.state === 'credentials-verified'
      )
      const stillLinked = latest.accounts.some(
        acc => acc.appId === app.id && acc.appRevision === app.revision && acc.staffId === message.senderStaffId && acc.state === 'linked'
      )
      if (!currentApp || !stillLinked || !hasLiveWebhook(message)) return
      await remote.reply(currentApp, message.sessionWebhook, outcome.replyText)
    })())
    return true
  }

  function receive(appId: string, appRevision: number, raw: unknown): boolean {
    if (closed) return false
    const frame = z.object({ data: z.string().max(128 * 1024) }).parse(raw)
    let parsedJson: unknown
    try { parsedJson = JSON.parse(frame.data) } catch { return false }
    if (
      parsedJson &&
      typeof parsedJson === 'object' &&
      'msgtype' in parsedJson &&
      (parsedJson as { msgtype?: unknown }).msgtype !== 'text'
    ) {
      // Acknowledge non-text messages (images, stickers, audio, etc.) without blocking Stream.
      return true
    }
    const parsedMessage = dingMessageSchema.safeParse(parsedJson)
    if (!parsedMessage.success) return false
    const message = parsedMessage.data

    const state = repository.read()
    const app = state.apps.find(item => item.id === appId && item.revision === appRevision && item.state === 'credentials-verified')
    if (message.senderIsBot || message.senderStaffId === message.robotCode) {
      const targetAssistantId = state.assistants.find(item => item.appId === appId && item.appRevision === appRevision && item.enabled)?.id ?? appId
      ports.botGateway?.recordBotLoopDrop?.('dingtalk', targetAssistantId)
      return false
    }
    if (!app || message.robotCode !== app.robotCode || message.senderCorpId !== message.chatbotCorpId) return false
    const lockedCorpId = app.corpId || app.observedCorpId
    if (lockedCorpId && message.chatbotCorpId !== lockedCorpId) return false

    // Handle zero-config DM pairing (`绑定 <6位码>` / `/bind <6位码>`) even when no assistant exists yet.
    // Never hijack natural-language prose (e.g. "绑定 GitHub ...") or normal group messages.
    const pairingActive = pairing.hasActive(appId, appRevision)
    const strictPairingCode = parseDingTalkPairingCode(message.text.content)
    if (message.conversationType === '1') {
      const explicitCommand = isExplicitDingTalkPairingCommand(message.text.content)
      if (explicitCommand || (pairingActive && looksLikeDingTalkPairingAttempt(message.text.content))) {
        return handlePairingMessage(app, message)
      }
    } else if (pairingActive && strictPairingCode !== null) {
      // Drop active 6-digit pairing codes accidentally pasted into a group chat so they never enter tasks/AI.
      return true
    }

    // The message identity is case-sensitive. Frame delivery IDs and session
    // webhooks may change on redelivery and are deliberately not the dedup key.
    const contentDigest = digest({
      id: message.msgId,
      appId,
      corpId: message.chatbotCorpId,
      sender: message.senderStaffId,
      group: message.conversationId,
      kind: message.conversationType,
      text: message.text.content,
      createAt: message.createAt
    })
    const prior = state.inbox.find(item => item.appId === appId && item.originalMessageId === message.msgId)
    if (prior) {
      if (prior.digest !== contentDigest) throw new IntegrationError('同一原消息 ID 的内容冲突，已阻止重复接入', 'conflict')
      return true
    }

    const candidates = state.assistants.filter(item => item.appId === appId && item.appRevision === appRevision && item.enabled)
    const accepted = candidates.filter(item => allowed(item, message))
    const admitted = accepted.length === 1
    const assistant = admitted ? accepted[0] : candidates[0]

    if (!admitted) {
      if (accepted.length === 0 && message.conversationType === '1') {
        const isLinkedPersonal = state.accounts.some(
          acc => acc.appId === appId && acc.appRevision === appRevision && acc.staffId === message.senderStaffId && acc.state === 'linked'
        )
        if (isLinkedPersonal) {
          return handleProfilePersonalDm(app, message)
        }
        if (pairing.hasActive(appId, appRevision) && pairing.allowHint(`unbound:${appId}:${message.senderStaffId}`)) {
          sendEphemeralReply(app, message, '请发送「绑定 <6位配对码>」完成身份绑定。')
        }
        if (!assistant) return true
      }
      if (!assistant) return false
    }

    ports.workspace.assertWorkspace(assistant.workspace)
    if (admitted && !app.observedCorpId) {
      repository.change(next => {
        const currentApp = next.apps.find(item => item.id === appId && item.revision === appRevision)
        if (currentApp && !currentApp.observedCorpId) currentApp.observedCorpId = message.chatbotCorpId
      })
    }

    if (ports.botGateway && admitted && message.conversationType === '2' && !message.text.content.trim().startsWith('/')) {
      const intake = ports.botGateway.intakeGroupBurst({
        channel: 'dingtalk',
        connectionId: assistant.id,
        connectionKind: 'dingtalk_assistant',
        chatId: message.conversationId,
        threadKey: message.conversationId,
        messageId: message.msgId,
        senderId: message.senderStaffId,
        senderIsBot: message.senderIsBot,
        botOwnId: message.robotCode,
        isGroup: true,
        isMentionedBot: true,
        text: message.text.content,
        atMs: message.createAt,
        onFlush: (burst) => {
          if (closed) return
          if (burst.blockedPii) {
            if (burst.blockNotice && hasLiveWebhook(message)) {
              void remote.reply(app, message.sessionWebhook, burst.blockNotice).catch(() => {})
            }
            return
          }
          const enqueuedText = `/task create ${burst.fencedPrompt}`
          const mergedMsg: DingMessage = { ...message, msgId: burst.primaryMessageId, text: { content: enqueuedText } }
          const mergedDigest = digest({
            id: mergedMsg.msgId,
            appId,
            corpId: mergedMsg.chatbotCorpId,
            sender: mergedMsg.senderStaffId,
            group: mergedMsg.conversationId,
            kind: mergedMsg.conversationType,
            text: enqueuedText,
            createAt: mergedMsg.createAt
          })
          repository.change(next => {
            if (next.inbox.length >= 10000) return
            if (next.inbox.some(item => item.appId === appId && (item.originalMessageId === mergedMsg.msgId || item.commandId === burst.commandId))) return
            next.inbox.push({
              id: randomUUID(), assistantId: assistant.id, assistantRevision: assistant.revision, appId, appRevision,
              originalMessageId: mergedMsg.msgId, senderStaffId: mergedMsg.senderStaffId, conversationId: mergedMsg.conversationId, receivedAt: Date.now(),
              state: 'received', taskRef: null, taskDir: null, execution: null, commandId: burst.commandId,
              taskOperationId: null, message: mergedMsg, digest: mergedDigest, deadline: Date.now() + assistant.policy.maxTurnMinutes * 60000,
              workspace: assistant.workspace, policy: { ...assistant.policy, execution: 'tasks-only', allowTaskUpdates: false },
              reply: assistant.policy.replyEnabled ? 'pending' : 'disabled',
              detail: '群聊突发消息已防抖合并并隔离封装，等待本机只读梳理建单',
            })
            const current = next.assistants.find(item => item.id === assistant.id)
            if (current) current.lastMessageAt = Date.now()
          })
          ports.changed?.()
          queueMicrotask(() => { if (!closed) tick() })
        },
      })
      if ((intake.reason === 'mute_updated' || !intake.accepted) && intake.replyNotice && hasLiveWebhook(message)) {
        void remote.reply(app, message.sessionWebhook, intake.replyNotice).catch(() => {})
      }
      return true
    }

    if (ports.botGateway && message.conversationType === '1' && OWNER_PREFLIGHT_RE.test(message.text.content.trim()) && ports.botGateway.handleOwnerDmWithPreflight) {
      const isVerifiedOwnerBinding = admitted && state.accounts.some(acc =>
        acc.appId === appId && acc.appRevision === appRevision && acc.staffId === message.senderStaffId && acc.state === 'linked',
      )
      void ports.botGateway.handleOwnerDmWithPreflight({
        channel: 'dingtalk',
        connectionId: assistant.id,
        senderId: message.senderStaffId,
        isVerifiedOwnerBinding,
        queryText: message.text.content,
        messageId: message.msgId,
      }).then((dmResult) => {
        if (hasLiveWebhook(message)) {
          return remote.reply(app, message.sessionWebhook, dmResult.replyText).catch(() => {})
        }
        return undefined
      }).catch(() => {})
      return true
    }

    if (ports.botGateway && message.conversationType === '1' && OWNER_READONLY_QUERY_RE.test(message.text.content.trim())) {
      const isVerifiedOwnerBinding = admitted && state.accounts.some(acc =>
        acc.appId === appId && acc.appRevision === appRevision && acc.staffId === message.senderStaffId && acc.state === 'linked',
      )
      const dmResult = ports.botGateway.handleOwnerDm({
        channel: 'dingtalk',
        connectionId: assistant.id,
        senderId: message.senderStaffId,
        isVerifiedOwnerBinding,
        queryText: message.text.content,
        messageId: message.msgId,
      })
      if (hasLiveWebhook(message)) {
        void remote.reply(app, message.sessionWebhook, dmResult.replyText).catch(() => {})
      }
      return true
    }

    repository.change(next => {
      if (next.inbox.length >= 10000) throw new IntegrationError('消息去重账本已满，停止 ACK；请处理容量，不能清空后重复执行', 'io')
      const currentApp = next.apps.find(item => item.id === appId && item.revision === appRevision)
      if (!currentApp) throw new IntegrationError('原应用已变更', 'conflict')
      if (admitted || currentApp.corpId === message.chatbotCorpId) currentApp.observedCorpId = message.chatbotCorpId
      next.inbox.push({
        id: randomUUID(), assistantId: assistant.id, assistantRevision: assistant.revision, appId, appRevision,
        originalMessageId: message.msgId, senderStaffId: message.senderStaffId, conversationId: message.conversationId, receivedAt: Date.now(),
        state: admitted ? 'received' : 'denied', taskRef: null, taskDir: null, execution: null, commandId: randomUUID(),
        taskOperationId: null, message, digest: contentDigest, deadline: Date.now() + assistant.policy.maxTurnMinutes * 60000,
        workspace: assistant.workspace, policy: assistant.policy, reply: assistant.policy.replyEnabled && admitted ? 'pending' : 'disabled',
        detail: admitted ? '原消息已持久化，等待本机处理' : accepted.length > 1 ? '多个助手权限范围重叠，已拒绝执行' : '发送者或会话未在助手允许范围内'
      })
      const current = next.assistants.find(item => item.id === assistant.id)
      if (current) current.lastMessageAt = Date.now()
    })
    ports.changed?.()
    if (admitted) queueMicrotask(() => { if (!closed) tick() })
    return true
  }

  async function execute(id: string): Promise<DingInbox> {
    const item = row(id)
    assertAdmission(item)
    if (!item.taskDir || !item.taskRef || !['task-created', 'pending'].includes(item.state)) throw new IntegrationError('仅已创建且等待执行的任务可以接入 Agent', 'conflict')
    if (item.execution) throw new IntegrationError('原执行命令已有回执，请查询原命令；不能重新发送', 'conflict')
    if (item.policy.execution === 'tasks-only') return dingInboxSchema.strip().parse(publish(id, { state: 'pending', detail: '此助手仅创建任务，未授权 Agent 执行' }))
    if (Date.now() >= item.deadline) return dingInboxSchema.strip().parse(publish(id, { state: 'denied', detail: '原消息执行期限已过，需要本机重新审阅' }))
    if (!ports.execution) return dingInboxSchema.strip().parse(publish(id, { state: 'pending', detail: '原生执行端口尚未接线，任务已保留等待本机处理' }))
    tasks.read(item.workspace, item.taskRef)
    // Persist the effect intent before native admission. An acknowledgement loss
    // is queried under this command UUID; it is never a new session/prompt.
    publish(id, { state: 'pending', execution: { commandId: item.commandId, state: 'unknown', sessionId: null, turnId: null, connectionGeneration: null, detail: '原生接入结果等待确认' } })
    try {
      assertAdmission(item)
      const parsedCmd = command(item.message.text.content)
      const promptText = parsedCmd.kind === 'create' ? parsedCmd.text : item.message.text.content
      const result = dingExecutionSchema.parse(await ports.execution.admit({
        commandId: item.commandId,
        workspace: item.workspace,
        runtimeId: item.policy.runtimeId,
        profileId: item.policy.profileId,
        taskDir: item.taskDir,
        text: promptText,
        deadline: item.deadline,
        permissionPolicy: 'original-native-approvals',
        source: { provider: 'dingtalk', messageId: item.originalMessageId, senderStaffId: item.senderStaffId }
      }))
      if (result.commandId !== item.commandId) throw new IntegrationError('原生执行回执命令身份不匹配', 'uncertain')
      return dingInboxSchema.strip().parse(publish(id, {
        execution: result,
        state: result.state === 'denied' ? 'denied' : result.state === 'unknown' ? 'unknown' : result.state === 'pending' ? 'pending' : 'completed',
        detail: result.detail
      }))
    } catch {
      return dingInboxSchema.strip().parse(publish(id, { state: 'unknown', detail: '原生接入响应未确认，请查询原命令；没有自动重试' }))
    }
  }

  async function observeExecution(id: string, cancel: boolean): Promise<DingInbox> {
    const item = row(id)
    if (!item.execution || !ports.execution) throw new IntegrationError('没有可查询的原生执行回执', 'conflict')
    if (cancel) publish(id, { execution: { ...item.execution, detail: '原取消命令意图已持久化，等待原生确认' } })
    const result = dingExecutionSchema.parse(await (cancel
      ? ports.execution.cancel({
          commandId: item.commandId,
          workspace: item.workspace,
          sessionId: item.execution.sessionId,
          turnId: item.execution.turnId,
          connectionGeneration: item.execution.connectionGeneration
        })
      : ports.execution.query({
          commandId: item.commandId,
          workspace: item.workspace,
          sessionId: item.execution.sessionId,
          turnId: item.execution.turnId,
          connectionGeneration: item.execution.connectionGeneration,
          deadline: item.deadline
        })))
    if (result.commandId !== item.commandId) throw new IntegrationError('执行查询返回了不同命令', 'conflict')
    return dingInboxSchema.strip().parse(publish(id, { execution: result, detail: result.detail }))
  }

  async function reply(id: string, customText?: string): Promise<void> {
    const item = row(id)
    if (item.reply !== 'pending') return
    const app = repository.read().apps.find(entry => entry.id === item.appId && entry.revision === item.appRevision && entry.state === 'credentials-verified')
    if (!app || !hasLiveWebhook(item.message)) {
      publish(id, { reply: 'failed' })
      return
    }
    assertAdmission(item)
    publish(id, { reply: 'dispatching' })
    const text = customText ?? `${item.detail}\n回执 ID：${id}${item.taskRef ? `\n任务：${item.taskRef}` : ''}`
    try {
      await remote.reply(app, item.message.sessionWebhook, text)
      publish(id, { reply: 'delivered' })
    } catch (error) {
      publish(id, { reply: error instanceof DingTalkRemoteError && error.definite ? 'failed' : 'unknown' })
    }
  }

  async function process(id: string): Promise<void> {
    const item = row(id)
    if (item.state !== 'received') return
    let cmd: Command
    try {
      assertAdmission(item)
      cmd = command(item.message.text.content)
    } catch (error) {
      publish(id, { state: 'denied', detail: error instanceof IntegrationError ? error.message.slice(0, 400) : '消息命令无效' })
      await reply(id)
      return
    }
    if (Date.now() >= item.deadline) {
      publish(id, { state: 'denied', detail: '消息处理期限已过，请在本机审阅' })
      return
    }

    if (cmd.kind === 'help') {
      publish(id, { state: 'completed', detail: '已返回指令帮助' })
      await reply(id, HELP_TEXT_ASSISTANT)
      return
    }

    if (cmd.kind === 'chat') {
      publish(id, { state: 'processing', detail: '正在生成 AI 回复…' })
      const outcome = await resolveAiReply(cmd.text, item.message.senderNick, item.workspace.root)
      publish(id, { state: outcome.state, detail: outcome.detail })
      await reply(id, outcome.replyText)
      return
    }

    publish(id, { state: 'processing', detail: '动作意图已持久化' })
    try {
      if (cmd.kind === 'create') {
        const task = await tasks.create(item.workspace, item.appId, item.message, cmd.text)
        repository.change(state => {
          const target = state.inbox.find(entry => entry.id === id)!
          target.taskRef = task.taskRef
          target.taskDir = task.taskDir
          target.taskOperationId = task.operationId
          target.state = 'task-created'
          target.detail = `任务已创建：${task.title}`.slice(0, 400)
        })
        if (cmd.run && item.policy.execution === 'native-approvals') await execute(id)
        else publish(id, {
          state: 'pending',
          detail: cmd.run
            ? item.policy.execution === 'tasks-only'
              ? '已创建任务；此助手未授权 Agent 执行'
              : '已创建任务；等待本机明确接入 Agent'
            : `任务已创建：${task.title}`.slice(0, 400)
        })
      } else {
        const target = row(cmd.receipt)
        if (
          target.assistantId !== item.assistantId ||
          target.senderStaffId !== item.senderStaffId ||
          target.conversationId !== item.conversationId ||
          !target.taskRef
        ) {
          throw new IntegrationError('目标回执不属于当前发送者、助手和会话', 'denied')
        }
        if (cmd.kind === 'execution' || cmd.kind === 'cancel') {
          const observed = await observeExecution(target.id, cmd.kind === 'cancel')
          publish(id, { state: 'completed', detail: observed.execution?.detail ?? '没有已确认执行' })
        } else {
          const task = tasks.read(item.workspace, target.taskRef)
          if (cmd.kind === 'update') {
            if (!item.policy.allowTaskUpdates) throw new IntegrationError('助手未授权任务更新', 'denied')
            assertAdmission(item)
            tasks.update(item.workspace, target.taskRef, task.revision, cmd.title, cmd.priority)
            publish(id, { state: 'completed', taskRef: task.taskRef, taskDir: task.taskDir, detail: '任务标题和优先级已更新；工作流状态由本机工作流管理' })
          } else {
            publish(id, {
              state: 'completed',
              taskRef: task.taskRef,
              taskDir: task.taskDir,
              detail: `${task.title}\n优先级：${task.priority}；本机状态：${task.status}${task.archived ? '（已归档）' : ''}`.slice(0, 400)
            })
          }
        }
      }
    } catch (error) {
      publish(id, {
        state: error instanceof IntegrationError && ['invalid', 'denied'].includes(error.kind) ? 'denied' : 'unknown',
        detail: error instanceof IntegrationError ? error.message.slice(0, 400) : '动作结果未确认，请在本机核实原回执；未自动重试'
      })
    }
    await reply(id)
  }

  function tick(): void {
    if (closed) return
    for (const item of repository.read().inbox) {
      if (active.size >= 2) break
      if (item.state !== 'received' || active.has(item.id)) continue
      const work = process(item.id).catch(() => { /* Durable processing intent remains visible for reconciliation. */ }).finally(() => active.delete(item.id))
      active.set(item.id, work)
    }
    // Reattach observations/deadlines to original commands after daemon restart;
    // this is query-only and cannot create another native session or prompt.
    for (const item of repository.read().inbox) {
      if (active.size >= 2) break
      if (!item.execution || !['unknown', 'admitted', 'pending'].includes(item.execution.state) || active.has(item.id)) continue
      const work = observeExecution(item.id, false).catch(() => {}).finally(() => active.delete(item.id))
      active.set(item.id, work)
    }
  }

  const work: IntegrationWorkPort = {
    supports: kind => kind === 'assistant',
    async dispatch({ job, workspace, signal }) {
      if (job.input.kind !== 'assistant') throw new IntegrationError('钉钉作业类型不支持', 'invalid')
      const item = row(job.input.inboxReceiptId)
      if (
        workspace.grantId !== item.workspace.grantId ||
        workspace.revision !== item.workspace.revision ||
        job.input.assistantId !== item.assistantId ||
        job.input.assistantRevision !== item.assistantRevision ||
        job.source.connectionId !== item.appId ||
        job.source.connectionRevision !== item.appRevision
      ) {
        throw new IntegrationError('钉钉作业所有者不匹配', 'denied')
      }
      if (signal.aborted) return { state: 'cancelled', evidenceRef: item.id, cursor: null, counts: { processed: 0, failed: 0, total: 1 } }
      if (item.state === 'received') await process(item.id)
      const latest = row(item.id)
      return {
        state: latest.state === 'unknown' || latest.state === 'processing'
          ? 'unknown'
          : latest.state === 'received' || latest.state === 'pending'
            ? 'paused'
            : latest.state === 'denied' || latest.state === 'failed'
              ? 'partially-failed'
              : 'completed',
        evidenceRef: latest.id,
        cursor: null,
        counts: { processed: 1, failed: latest.state === 'denied' || latest.state === 'failed' ? 1 : 0, total: 1 }
      }
    },
    async reconcile({ job, workspace }) {
      if (job.input.kind !== 'assistant') return { resolved: false, evidenceRef: null }
      const item = row(job.input.inboxReceiptId)
      if (workspace.workspaceId !== item.workspace.workspaceId || workspace.root !== item.workspace.root) {
        throw new IntegrationError('作业工作区不匹配', 'denied')
      }
      if (item.execution) await observeExecution(item.id, false)
      const latest = row(item.id)
      return {
        resolved: !['received', 'processing', 'unknown'].includes(latest.state) && latest.execution?.state !== 'unknown',
        evidenceRef: latest.id
      }
    }
  }

  return {
    receive,
    execute,
    observeExecution,
    row,
    tick,
    work,
    hasActiveWork: () => active.size > 0,
    recover() {
      repository.change(state => {
        for (const item of state.inbox) {
          if (item.state === 'processing') {
            item.state = 'unknown'
            item.detail = '上次动作已派发但结果未确认；未自动重放'
          }
          if (item.reply === 'dispatching') item.reply = 'unknown'
        }
        for (const delivery of state.deliveries) {
          if (delivery.state === 'dispatching' || delivery.state === 'prepared') {
            delivery.state = 'unknown'
            delivery.detail = '上次发送结果未确认；禁止盲目重发'
          }
        }
      })
    },
    closeAdmission() { closed = true },
    async close() { closed = true; await Promise.allSettled([...active.values()]) }
  }
}
