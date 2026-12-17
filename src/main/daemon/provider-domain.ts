import { runtimeWireSchema, type RuntimeWire } from '../../shared/daemon/wire'
import { PROVIDER_METHOD_SET, PROVIDER_MUTATING_METHOD_NAMES } from '../../shared/daemon/method-manifest'
import type { ProviderDaemonMethod } from '../../shared/daemon-domains'
import type { DaemonRequest, ProcessOwner } from '../../shared/daemon'
import { isProviderReadMethod, providerReadEnvelopeSchema } from '../../shared/provider-cancellation'
import { ProviderCancellation } from './provider-cancellation'
import { RuntimeCommands } from './runtime/commands'
import { DaemonError } from '../platform/errors'

export interface ProviderWireCodec {
  unpack(root: string, wire: RuntimeWire): unknown
  pack(root: string, value: unknown): RuntimeWire
}

const PROVIDER_MUTATING_SET: ReadonlySet<string> = new Set(PROVIDER_MUTATING_METHOD_NAMES)

export interface ProviderRegistration {
  add<Input, Output>(method: ProviderDaemonMethod, request: { parse(value: unknown): Input }, response: { parse(value: unknown): Output }, action: (input: Input, signal?: AbortSignal) => Promise<Output>): void
}

/** Only explicitly registered feature functions can be invoked. No object paths,
 * reflection, arbitrary module lookup or shell command enters this registry. */
export class ProviderDomain {
  private readonly actions = new Map<string, (input: unknown, signal?: AbortSignal) => Promise<unknown>>()
  constructor(private readonly codec: ProviderWireCodec, private readonly commands: RuntimeCommands, private readonly cancellation: ProviderCancellation) {}
  mount<Result>(methods: readonly ProviderDaemonMethod[], install: (domain: ProviderRegistration) => Result): { value: Result; dispose(): void } {
    const allowed = new Set(methods)
    const staged = new Map<string, (input: unknown, signal?: AbortSignal) => Promise<unknown>>()
    if (!allowed.size || allowed.size !== methods.length || methods.some(method => !PROVIDER_METHOD_SET.has(method))) throw new Error('Invalid provider method declaration')
    for (const method of allowed) {
      if (this.actions.has(method)) throw new Error(`Duplicate provider method: ${method}`)
    }
    const value = install({
      add(method, request, response, action) {
        if (!allowed.has(method) || staged.has(method)) throw new Error(`Invalid provider method registration: ${method}`)
        staged.set(method, async (raw, signal) => response.parse(await action(request.parse(raw), signal)))
      }
    })
    for (const method of allowed) {
      if (!staged.has(method) || this.actions.has(method)) throw new Error(`Missing or duplicate provider method: ${method}`)
    }
    for (const [method, action] of staged) this.actions.set(method, action)
    return {
      value,
      dispose: () => {
        for (const [method, action] of staged) {
          if (this.actions.get(method) === action) this.actions.delete(method)
        }
      }
    }
  }
  handles(method: string): boolean { return this.actions.has(method) }
  async dispatch(request: DaemonRequest, actor: ProcessOwner): Promise<unknown> {
    const action = this.actions.get(request.method)
    if (!action) throw new DaemonError('E_UNAVAILABLE', 'The provider method has no installed owner.')
    const root = request.workspace?.root ?? '@profile'
    const raw = this.codec.unpack(root, runtimeWireSchema.parse(request.payload))
    const envelope = isProviderReadMethod(request.method) ? providerReadEnvelopeSchema.safeParse(raw) : null
    const input = envelope?.success ? envelope.data.input : raw
    const execute = async (signal?: AbortSignal) => {
      const invoke = async () => this.codec.pack(root, await action(input, signal))
      if (PROVIDER_MUTATING_SET.has(request.method)) {
        if (!request.commandId) throw new DaemonError('E_INVALID_ARG', 'Provider writes require their original command ID.')
        if (request.method === 'jenkins.workspace.deliveryTrigger' &&
            (!input || typeof input !== 'object' || !('commandId' in input) || input.commandId !== request.commandId)) {
          throw new DaemonError('E_CONFLICT', 'Jenkins 触发请求须沿用原命令编号。')
        }
        return this.commands.run(root, request.commandId, request.method, input, invoke)
      }
      return invoke()
    }
    if (envelope?.success && isProviderReadMethod(request.method)) return this.cancellation.run(actor, request.workspace, request.method, envelope.data.providerRead, execute)
    return execute()
  }
}
