import { createServer } from 'node:net'
import type { ApplicationConfig, ApplicationLaunch, ApplicationPort } from '../../../shared/app-runtime'
import { canChangeGroupPorts, portRuleProblem, type TaskRuntimeGroupNode } from '../../../shared/task-runtime-group'
import { IpcErrorCode } from '../../../shared/ipc-errors'
import type { GroupInspection } from './task-runtime-group-inspection'
import { AppRuntimeError, type RuntimePortAssignment } from './types'

function conflict(message: string): AppRuntimeError {
  return new AppRuntimeError(message, IpcErrorCode.Conflict, 'PORT_CONFLICT')
}

/** Only modify literal Vite argv. Shell bodies and package scripts may run additional commands. */
export function vitePort(launch: ApplicationLaunch): number | undefined {
  if (launch.kind !== 'argv') return
  const { executable, args } = launch
  const tool = executable.split(/[\\/]/).pop()?.replace(/\.(?:cmd|exe)$/i, '')
  const vite = tool === 'vite' || tool === 'node' && /(?:^|[\\/])vite[\\/]bin[\\/]vite\.js$/.test(args[0]) ||
    tool === 'pnpm' && args[0] === 'exec' && args[1] === 'vite'
  if (!vite || args.includes('--') || args.filter(arg => /^--port(?:=|$)/.test(arg)).length !== 1 ||
      args.filter(arg => /^--host(?:=|$)/.test(arg)).length > 1 ||
      args.some(arg => /^--(?:no-strictPort|strictPort=|strict-port)/.test(arg)) ||
      args.some((arg, index) => arg === '--strictPort' && args[index + 1] === 'false')) return
  const index = args.findIndex(arg => /^--port(?:=|$)/.test(arg))
  const value = args[index] === '--port' ? args[index + 1] : args[index].slice(7)
  if (/^[1-9]\d{0,4}$/.test(value) && Number(value) <= 65535) return Number(value)
}

export function rewriteVite(launch: ApplicationLaunch, vite: NonNullable<RuntimePortAssignment['vite']>): ApplicationLaunch {
  if (launch.kind !== 'argv' || vitePort(launch) !== vite.original) throw conflict('Vite 端口参数已变化。')
  const args = [...launch.args]
  const index = args.findIndex(arg => /^--port(?:=|$)/.test(arg))
  if (args[index] === '--port') args[index + 1] = String(vite.port)
  else args[index] = `--port=${vite.port}`
  const hostIndex = args.findIndex(arg => /^--host(?:=|$)/.test(arg))
  if (hostIndex < 0) args.push('--host', vite.host)
  else if (args[hostIndex] === '--host' && args[hostIndex + 1] && !args[hostIndex + 1].startsWith('-')) args[hostIndex + 1] = vite.host
  else args[hostIndex] = `--host=${vite.host}`
  if (!args.includes('--strictPort')) args.push('--strictPort')
  return { ...launch, args }
}

export function describePortRules(node: TaskRuntimeGroupNode, config: ApplicationConfig): void {
  const { readiness, ports } = config
  if (readiness.kind === 'none' || !ports.length || new Set(ports.map(item => item.port)).size !== ports.length) return
  const url = readiness.kind === 'http' ? new URL(readiness.url) : undefined
  const probe = readiness.kind === 'tcp' ? readiness.port : Number(url?.port || (url?.protocol === 'https:' ? 443 : 80))
  const host = ports[0].host
  if (!ports.some(item => item.port === probe) || ports.some(item => item.host !== host)) return
  const probeHost = readiness.kind === 'tcp' ? readiness.host : url?.hostname.replace(/^\[|\]$/g, '')
  const localHost = host === '::' ? '::1' : host === '0.0.0.0' ? '127.0.0.1' : host
  if (probeHost !== localHost && !(probeHost === 'localhost' && localHost !== '127.0.0.2')) return
  if (url && (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)) return
  const vite = vitePort(config.launch)
  if (vite !== undefined && !ports.some(item => item.port === vite)) return
  // An explicit CLI port overrides environment-based bindings.
  if (!vite && config.launch.kind === 'argv' &&
      config.launch.args.some(arg => /^(?:--|-D)(?:server\.)?port(?:=|$)/i.test(arg))) return
  node.probePort = probe
  node.probeProtocol = readiness.kind === 'tcp' ? 'tcp' : url?.protocol === 'https:' ? 'https' : 'http'
  node.vitePort = vite
  node.listenHost = localHost
  const rule = node.portRewrite
  if (rule && !node.originalPorts) node.canChangePorts = !portRuleProblem(node, rule)
}

function freePort(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const listener = createServer()
    listener.once('error', () => reject(conflict(`无法在 ${host} 分配端口。`)))
    listener.listen({ host, port: 0, exclusive: true }, () => {
      const address = listener.address()
      listener.close(() => {
        if (!address || typeof address === 'string') reject(conflict('无法分配端口。'))
        else resolve(address.port)
      })
    })
  })
}

function origin(protocol: string, host: string, port: number): string {
  return `${protocol}://${host === '::1' ? '[::1]' : host}:${port}`
}

export async function allocateGroupPorts(group: GroupInspection, selected: string[], reserved: () => Set<number>) {
  const nodes = group.plan.nodes.filter(node => selected.includes(node.id))
  if (!canChangeGroupPorts(nodes) || nodes.some(node => !group.plans.get(node.id)?.app.canStart)) {
    throw conflict('请选择已配置端口规则的整组服务。')
  }
  const occupied = new Set(group.plan.nodes.flatMap(node => node.ports))
  const mappings = new Map<string, Map<number, ApplicationPort>>()
  for (const node of nodes) {
    if (!node.portRewrite) throw conflict('请先配置端口规则。')
    const { host } = node.portRewrite
    const ports = new Map<number, ApplicationPort>()
    for (const original of node.ports) {
      for (let attempt = 0; attempt < 32; attempt++) {
        const port = await freePort(host)
        if (occupied.has(port) || reserved().has(port)) continue
        ports.set(original, { host, port })
        occupied.add(port)
        break
      }
      if (!ports.has(original)) throw conflict('可用端口不足，请排队。')
    }
    mappings.set(node.id, ports)
  }
  const assignments = new Map<string, RuntimePortAssignment>()
  for (const node of nodes) {
    const plan = group.plans.get(node.id)
    const rule = node.portRewrite
    const ports = mappings.get(node.id)
    if (!plan || !rule || !ports || !node.listenHost) throw conflict('端口规则已变化。')
    const { readiness, stopTimeoutMs } = plan.app.definition
    const assignedPort = (original: number): number => {
      const listener = ports.get(original)
      if (!listener) throw conflict('端口规则缺少对应的监听端口。')
      return listener.port
    }
    const probe = assignedPort(rule.probe)
    if (readiness.kind === 'none') throw conflict('请设置就绪探针。')
    let rewritten: ApplicationConfig['readiness']
    if (readiness.kind === 'http') {
      const url = new URL(readiness.url)
      url.hostname = rule.host === '::1' ? '[::1]' : rule.host
      url.port = String(probe)
      rewritten = { ...readiness, url: url.href }
    } else {
      rewritten = { ...readiness, host: rule.host, port: probe }
    }
    const assignment: RuntimePortAssignment = {
      basePlanId: plan.id, variables: [],
      policy: { ports: [...ports.values()], stopTimeoutMs, readiness: rewritten },
      page: rule.entry ? origin(rule.entryProtocol ?? (node.probeProtocol === 'https' ? 'https' : 'http'),
        rule.host, assignedPort(rule.entry)) : null,
    }
    for (const { key, port } of [...rule.listen, ...(rule.hotReload ? [rule.hotReload] : [])]) {
      const value = assignedPort(port)
      if (key === '--port') assignment.vite = { original: port, port: value, host: rule.host }
      else assignment.variables.push({ key, original: String(port), value: String(value) })
    }
    if (rule.hostKey) assignment.variables.push({ key: rule.hostKey, original: plan.app.definition.ports[0].host, value: rule.host })
    for (const { key, target, port, protocol, path } of rule.urls) {
      const listener = mappings.get(target)?.get(port)
      const old = nodes.find(item => item.id === target)
      if (!listener || !old?.listenHost) throw conflict(`请核对 ${key} 对应的服务和端口。`)
      assignment.variables.push({ key, original: origin(protocol, old.listenHost, port) + path,
        value: origin(protocol, listener.host, listener.port) + path })
    }
    assignments.set(node.id, assignment)
  }
  return assignments
}
