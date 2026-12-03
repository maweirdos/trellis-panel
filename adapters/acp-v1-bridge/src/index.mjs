#!/usr/bin/env node
/**
 * ACP compatibility bridge.
 *
 * The bridge presents ACP v2 on its own stdin/stdout and runs one ACP v1
 * agent behind a private stdio connection.  It deliberately contains no
 * provider-specific logic.  The command to run is passed after `--`.
 */
import { spawn } from 'node:child_process'
import { delimiter, isAbsolute, join } from 'node:path'
import { statSync } from 'node:fs'

const V2 = 2
const V1 = 1
const MAX_LINE = 2 * 1024 * 1024

const writeStdout = (message) => {
  try { process.stdout.write(`${JSON.stringify(message)}\n`) } catch { /* stdout is closing */ }
}

const asObject = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
const hasId = (message) => Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== null
const sanitizeStderr = value => String(value)
  .replace(/Bearer\s+[^\s"']+/giu, 'Bearer [redacted]')
  .replace(/\b(api[_-]?key|token|password|secret)\b\s*[:=]\s*\S+/giu, '$1 [redacted]')

const reply = (id, result) => writeStdout({ jsonrpc: '2.0', id, result })
const fail = (id, code, message, data) => writeStdout({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } })

function errorObject(error) {
  if (error && typeof error === 'object' && typeof error.code === 'number') {
    return { code: error.code, message: typeof error.message === 'string' ? error.message : 'ACP bridge request failed', ...(error.data === undefined ? {} : { data: error.data }) }
  }
  return { code: -32000, message: error instanceof Error ? error.message : String(error) }
}

function regularFile(path) {
  try { return typeof path === 'string' && statSync(path).isFile() } catch { return false }
}

function cmdQuote(value) {
  const escaped = String(value).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')
  return `"${escaped}"`
}

function launchShape(command, args) {
  const batch = process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(command)
  if (!batch) return { command, args, windowsVerbatimArguments: false }
  const root = process.env.SystemRoot || 'C:\\Windows'
  const line = [command, ...args].map((part, index) => index === 0 ? part : cmdQuote(part)).join(' ')
  return { command: join(root, 'System32', 'cmd.exe'), args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true }
}

function killTree(child) {
  if (!child?.pid) return Promise.resolve()
  return new Promise(resolve => {
    if (process.platform === 'win32') {
      let done = false
      const finish = () => { if (!done) { done = true; resolve() } }
      try {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        killer.once('close', finish)
        killer.once('error', finish)
        setTimeout(finish, 5000).unref()
      } catch { finish() }
      return
    }
    try { child.kill('SIGTERM') } catch { /* already gone */ }
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} ; resolve() }, 3000)
    timer.unref()
    child.once('exit', () => { clearTimeout(timer); resolve() })
  })
}

function parseArgs(argv) {
  const marker = argv.indexOf('--')
  const commandArgs = marker < 0 ? [] : argv.slice(marker + 1)
  if (!commandArgs.length || !commandArgs[0]) throw new Error('ACP v1 bridge requires a target command after --')
  return commandArgs
}

function mapConfigOptionToV2(option) {
  const source = asObject(option)
  const id = typeof source.configId === 'string' ? source.configId : source.id
  if (!id) return { ...source }
  const result = { ...source, configId: id }
  if (Array.isArray(result.options)) result.options = mapSelectOptionsToV2(result.options)
  delete result.id
  return result
}

function mapSelectOptionsToV2(value) {
  if (!Array.isArray(value)) return value
  return value.map(item => {
    const source = asObject(item)
    if (!Array.isArray(source.options)) return { ...source }
    const groupId = typeof source.groupId === 'string' ? source.groupId : source.group
    const result = { ...source, options: mapSelectOptionsToV2(source.options), ...(groupId ? { groupId } : {}) }
    delete result.group
    return result
  })
}

function mapConfigOptionsToV2(value) {
  if (!Array.isArray(value)) return value
  return value.map(mapConfigOptionToV2)
}

function mapConfigOptionToV1(option) {
  const source = asObject(option)
  const id = typeof source.id === 'string' ? source.id : source.configId
  if (!id) return { ...source }
  const result = { ...source, id }
  if (Array.isArray(result.options)) result.options = mapSelectOptionsToV1(result.options)
  delete result.configId
  return result
}

function mapSelectOptionsToV1(value) {
  if (!Array.isArray(value)) return value
  return value.map(item => {
    const source = asObject(item)
    if (!Array.isArray(source.options)) return { ...source }
    const group = typeof source.group === 'string' ? source.group : source.groupId
    const result = { ...source, options: mapSelectOptionsToV1(source.options), ...(group ? { group } : {}) }
    delete result.groupId
    return result
  })
}

function mapConfigOptionsToV1(value) {
  if (!Array.isArray(value)) return value
  return value.map(mapConfigOptionToV1)
}

function mapV1ToV2Initialize(response) {
  const source = asObject(response)
  const legacy = asObject(source.agentCapabilities)
  const session = asObject(legacy.sessionCapabilities)
  const sessionCapabilities = {}
  const marker = value => value === true ? {} : value === false ? undefined : value
  const prompt = {}
  const legacyPrompt = asObject(legacy.promptCapabilities)
  for (const key of ['image', 'audio', 'embeddedContext']) {
    const value = marker(legacyPrompt[key])
    if (value !== undefined) prompt[key] = value
  }
  const mcp = {}
  const legacyMcp = asObject(legacy.mcpCapabilities)
  for (const key of ['stdio', 'http', 'acp']) {
    const value = marker(legacyMcp[key])
    if (value !== undefined) mcp[key] = value
  }
  for (const key of ['delete', 'additionalDirectories', 'fork']) {
    const value = marker(session[key])
    if (value !== undefined) sessionCapabilities[key] = value
  }
  const capabilities = {
    ...(Object.keys(sessionCapabilities).length || Object.keys(prompt).length || Object.keys(mcp).length || legacy.loadSession ? {
      session: {
        ...sessionCapabilities,
        ...(Object.keys(prompt).length ? { prompt } : {}),
        ...(Object.keys(mcp).length ? { mcp } : {}),
      }
    } : {}),
    ...(legacy.auth ? { auth: legacy.auth } : {}),
  }
  const info = asObject(source.agentInfo)
  return {
    protocolVersion: V2,
    info: { name: typeof info.name === 'string' ? info.name : 'acp-v1-bridge', version: typeof info.version === 'string' ? info.version : '1.0.0', ...(info.title === undefined ? {} : { title: info.title }) },
    ...(Object.keys(capabilities).length ? { capabilities } : {}),
    ...(Array.isArray(source.authMethods) ? { authMethods: source.authMethods } : {}),
    ...(source._meta == null ? {} : { _meta: source._meta }),
  }
}

function mapV2ToV1Initialize(params) {
  const source = asObject(params)
  const clientInfo = asObject(source.clientInfo ?? source.info)
  const capabilities = asObject(source.clientCapabilities ?? source.capabilities)
  return {
    protocolVersion: V1,
    ...(Object.keys(capabilities).length ? { clientCapabilities: capabilities } : {}),
    ...(Object.keys(clientInfo).length ? { clientInfo } : {}),
    ...(source._meta == null ? {} : { _meta: source._meta }),
  }
}

function mapToolCall(update, preferUpdate = false) {
  const source = asObject(update)
  const id = source.toolCallId ?? source.tool_call_id ?? source.id ?? source.tool_call?.id
  const result = { ...source, ...(id === undefined ? {} : { toolCallId: id }) }
  delete result.tool_call_id
  delete result.id
  if (result.toolCall && result.toolCallId === undefined) result.toolCallId = result.toolCall.id
  delete result.toolCall
  return result
}

function mapPlanUpdate(update) {
  const source = asObject(update)
  const plan = source.plan ?? source.content ?? source
  if (source.plan && typeof source.plan === 'object') return { ...source, plan: source.plan }
  return { ...source, plan: asObject(plan) }
}

function mapSessionUpdateToV2(update) {
  const source = asObject(update)
  const tag = source.sessionUpdate ?? source.type ?? source.kind
  if (tag === 'tool_call' || tag === 'tool_call_update' || tag === 'tool_call_content_chunk') {
    return { ...mapToolCall(source, tag !== 'tool_call'), sessionUpdate: tag === 'tool_call' ? 'tool_call_update' : tag }
  }
  if (tag === 'plan' || tag === 'plan_update') return { ...mapPlanUpdate(source), sessionUpdate: 'plan_update' }
  if (tag === 'config_option_update') return { ...source, configOptions: mapConfigOptionsToV2(source.configOptions), sessionUpdate: tag }
  if (tag === 'state_update' && source.state === 'idle' && source.stopReason === undefined && source.reason !== undefined) return { ...source, stopReason: source.reason, sessionUpdate: tag }
  if (tag === 'current_mode_update' || tag === 'notice') return undefined
  if (!['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'state_update', 'available_commands_update', 'session_info_update', 'usage_update', 'compaction_update', 'compaction_summary_chunk', 'subagent_update', 'session_message', 'session_message_chunk'].includes(tag)) return undefined
  return { ...source, sessionUpdate: tag || 'notice' }
}

function mapSessionUpdateToV1(update) {
  const source = asObject(update)
  const tag = source.sessionUpdate ?? source.type ?? source.kind
  if (tag === 'tool_call' || tag === 'tool_call_update' || tag === 'tool_call_content_chunk') {
    const result = { ...mapToolCall(source), sessionUpdate: tag }
    delete result.configId
    return result
  }
  if (tag === 'plan_update') return { ...source, ...mapPlanUpdate(source), sessionUpdate: 'plan_update' }
  if (tag === 'config_option_update') return { ...source, configOptions: mapConfigOptionsToV1(source.configOptions), sessionUpdate: tag }
  return { ...source, sessionUpdate: tag || 'notice' }
}

function mapPermissionToV2(params) {
  const source = asObject(params)
  const toolCall = mapToolCall(source.toolCall ?? source.subject?.toolCall ?? source)
  const title = source.title ?? toolCall.title ?? toolCall.name ?? '工具调用需要权限'
  return {
    ...source,
    title,
    subject: { type: 'tool_call', toolCall },
    ...(Array.isArray(source.options) ? { options: source.options } : { options: [] }),
  }
}

function mapPermissionToV1(params) {
  const source = asObject(params)
  const subject = asObject(source.subject)
  const toolCall = source.toolCall ?? subject.toolCall
  return { ...source, ...(toolCall ? { toolCall: mapToolCall(toolCall) } : {}) }
}

function mapParamsToV1(method, params) {
  const source = asObject(params)
  if (method === 'initialize') return mapV2ToV1Initialize(source)
  if (method === 'auth/login') return source
  if (method === 'auth/logout') return source
  if (method === 'session/resume') {
    const { replayFrom: _replayFrom, ...rest } = source
    return rest
  }
  if (method === 'session/set_config_option') {
    const result = { ...source }
    if (source.configId !== undefined) { result.id = source.configId; delete result.configId }
    return result
  }
  return source
}

function mapResultToV2(method, result) {
  const source = asObject(result)
  if (method === 'initialize') return mapV1ToV2Initialize(source)
  if (method === 'session/new' || method === 'session/load' || method === 'session/resume' || method === 'session/fork' || method === 'session/set_config_option') {
    return { ...source, ...(source.configOptions === undefined ? {} : { configOptions: mapConfigOptionsToV2(source.configOptions) }) }
  }
  return result
}

function mapMethodToV1(method) {
  if (method === 'auth/login') return 'authenticate'
  if (method === 'auth/logout') return 'logout'
  return method
}

function mapInternalNotificationToV2(message) {
  if (message.method === 'session/update') {
    const params = asObject(message.params)
    const update = mapSessionUpdateToV2(params.update)
    return update === undefined ? undefined : { ...message, params: { ...params, update } }
  }
  if (message.method === 'session/request_permission') return { ...message, params: mapPermissionToV2(message.params) }
  return message
}

const commandArgs = parseArgs(process.argv.slice(2))
const launch = launchShape(commandArgs[0], commandArgs.slice(1))
const child = spawn(launch.command, launch.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: launch.windowsVerbatimArguments })
let stopping = false
let initialized = false
let nextBridgeId = 1
let externalBuffer = ''
let internalBuffer = ''
let childStderrTail = ''
let stderrReported = false
const internalPending = new Map()
const internalRequests = new Map()

function sendInternal(message) {
  if (!child.stdin.writable) throw new Error('ACP v1 process stdin is closed')
  child.stdin.write(`${JSON.stringify(message)}\n`)
}

function sendInternalRequest(method, params) {
  const id = `bridge-${nextBridgeId++}`
  return new Promise((resolve, reject) => {
    internalPending.set(String(id), { resolve, reject, method })
    try { sendInternal({ jsonrpc: '2.0', id, method, params }) } catch (error) { internalPending.delete(String(id)); reject(error) }
  })
}

async function forwardExternalRequest(message) {
  const method = message.method
  const mappedMethod = mapMethodToV1(method)
  const params = mapParamsToV1(method, message.params)
  try {
    let result
    try {
      result = await sendInternalRequest(mappedMethod, params)
    } catch (error) {
      // ACP v1 deployments split resume support between session/resume and the
      // older session/load surface. Retry only that explicit capability miss.
      if (method !== 'session/resume' || error?.code !== -32601) throw error
      result = await sendInternalRequest('session/load', params)
    }
    if (method === 'initialize') initialized = true
    reply(message.id, mapResultToV2(method, result))
  } catch (error) {
    const failure = errorObject(error)
    fail(message.id, failure.code, failure.message, failure.data)
  }
}

function handleExternal(message) {
  if (!message || typeof message !== 'object') return
  if (message.method === '$/cancel_request') {
    try { sendInternal({ ...message, params: message.params }) } catch {}
    return
  }
  if (message.id !== undefined && message.method) {
    if (!initialized && message.method !== 'initialize') { fail(message.id, -32000, 'ACP v2 bridge is not initialized'); return }
    void forwardExternalRequest(message)
    return
  }
  if (typeof message.method === 'string') {
    try {
      const method = mapMethodToV1(message.method)
      sendInternal({ ...message, method, params: mapParamsToV1(message.method, message.params) })
    } catch { /* child shutdown is reported through its exit path */ }
    return
  }
  if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
    const key = String(message.id)
    const request = internalRequests.get(key)
    if (!request) return
    internalRequests.delete(key)
    try { sendInternal({ jsonrpc: '2.0', id: request.internalId, ...(message.error ? { error: message.error } : { result: message.result }) }) } catch {}
  }
}

function handleInternal(message) {
  if (!message || typeof message !== 'object') return
  if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
    const key = String(message.id)
    const pending = internalPending.get(key)
    if (!pending) {
      const request = internalRequests.get(key)
      if (request) {
        internalRequests.delete(key)
        writeStdout({ ...message, id: request.externalId })
      }
      return
    }
    internalPending.delete(key)
    if (message.error) pending.reject(Object.assign(new Error(message.error.message || 'ACP v1 request failed'), message.error))
    else pending.resolve(message.result)
    return
  }
  if (typeof message.method !== 'string') return
  if (message.method === 'session/request_permission') {
    const externalId = `bridge-permission-${nextBridgeId++}`
    internalRequests.set(String(externalId), { internalId: message.id, externalId })
    writeStdout({ ...mapInternalNotificationToV2(message), id: externalId })
    return
  }
  if (message.id !== undefined) {
    const externalId = `bridge-request-${nextBridgeId++}`
    internalRequests.set(String(externalId), { internalId: message.id, externalId })
    writeStdout({ ...message, id: externalId })
    return
  }
  const mapped = mapInternalNotificationToV2(message)
  if (mapped !== undefined) writeStdout(mapped)
}

function consumeChunk(chunk, side) {
  const key = side === 'external' ? 'externalBuffer' : 'internalBuffer'
  let buffer = side === 'external' ? externalBuffer : internalBuffer
  buffer += chunk.toString('utf8')
  if (buffer.length > MAX_LINE * 2) { stop(1); return }
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const raw = buffer.slice(0, index).replace(/\r$/, '')
    buffer = buffer.slice(index + 1)
    if (!raw.trim()) continue
    if (raw.length > MAX_LINE) { stop(1); return }
    try {
      const message = JSON.parse(raw)
      if (side === 'external') handleExternal(message); else handleInternal(message)
    } catch { if (side === 'external') stop(1) }
  }
  if (side === 'external') externalBuffer = buffer; else internalBuffer = buffer
}

async function stop(code = 0) {
  if (stopping) return
  stopping = true
  for (const pending of internalPending.values()) pending.reject(new Error('ACP bridge stopped'))
  internalPending.clear()
  try { child.stdin.end() } catch {}
  await killTree(child)
  if (!stderrReported && childStderrTail.trim()) {
    stderrReported = true
    process.stderr.write(`[acp-v1-bridge] ${sanitizeStderr(childStderrTail).trim()}\n`)
  }
  process.exitCode = code
}

child.stdout.on('data', chunk => consumeChunk(chunk, 'internal'))
child.stderr.on('data', chunk => {
  childStderrTail = `${childStderrTail}${chunk.toString('utf8')}`.slice(-2000)
})
child.once('error', error => { if (!stopping) { for (const pending of internalPending.values()) pending.reject(error); void stop(1) } })
child.once('exit', (code) => { if (!stopping && code !== 0) void stop(1) })
process.stdin.on('data', chunk => consumeChunk(chunk, 'external'))
process.stdin.on('end', () => { void stop(0) })
process.once('SIGINT', () => { void stop(0) })
process.once('SIGTERM', () => { void stop(0) })

