import { extensionIdPattern } from '../../shared/contracts/extension-id'

export interface ExtensionScope {
  readonly signal: AbortSignal
  defer(release: () => void | Promise<void>): void
}

export interface Extension<Id extends string, Value> {
  readonly apiVersion: 1
  readonly id: Id
  readonly requires?: readonly Id[]
  activate(scope: ExtensionScope): Value | Promise<Value>
}

interface Activation<Value> {
  readonly controller: AbortController
  readonly resources: AsyncDisposableStack
  readonly ready: Promise<Value>
}

export class ExtensionHost<Id extends string, Value extends object> {
  private readonly definitions = new Map<Id, Extension<Id, Value>>()
  private readonly activations = new Map<Id, Activation<Value>>()
  private readonly active = new Map<Id, Value>()
  private readonly stopping = new Map<Id, Promise<void>>()
  private readonly cleanupFailures = new Map<Id, unknown>()
  private closing?: Promise<void>

  constructor(extensions: readonly Extension<Id, Value>[]) {
    for (const extension of extensions) {
      const { id, apiVersion, requires, activate } = extension
      if (apiVersion !== 1 || !extensionIdPattern.test(id)) throw new Error('Invalid extension identity or API version')
      if (this.definitions.has(id)) throw new Error(`Duplicate extension: ${id}`)
      this.definitions.set(id, { id, apiVersion, requires: requires?.slice(), activate })
    }
    const checked = new Set<Id>()
    const visiting = new Set<Id>()
    const visit = (id: Id): void => {
      if (checked.has(id)) return
      const definition = this.definitions.get(id)
      if (!definition) throw new Error(`Missing extension: ${id}`)
      if (visiting.has(id)) throw new Error(`Cyclic extension dependency: ${id}`)
      visiting.add(id)
      definition.requires?.forEach(visit)
      visiting.delete(id)
      checked.add(id)
    }
    this.definitions.forEach((_, id) => visit(id))
  }

  get(id: Id): Value | undefined {
    return this.active.get(id)
  }

  instances(): Value[] {
    return [...this.active.values()]
  }

  ensure(id: Id): Promise<Value> {
    const definition = this.definitions.get(id)
    if (!definition || this.closing || this.stopping.has(id) || this.cleanupFailures.has(id)) return Promise.reject(new Error(`Extension unavailable: ${id}`))
    const existing = this.activations.get(id)
    if (existing) return existing.ready
    const controller = new AbortController()
    const resources = new AsyncDisposableStack()
    const { signal } = controller
    const ready = Promise.resolve().then(async () => {
      try {
        for (const dependency of definition.requires ?? []) {
          signal.throwIfAborted()
          await this.ensure(dependency)
        }
        signal.throwIfAborted()
        const value = await definition.activate({ signal, defer: release => resources.defer(release) })
        signal.throwIfAborted()
        this.active.set(id, value)
        return value
      } catch (error) {
        controller.abort()
        try { await resources.disposeAsync() }
        catch (cleanup) {
          this.cleanupFailures.set(id, cleanup)
          throw new AggregateError([error, cleanup], `Extension rollback failed: ${id}`)
        } finally { this.activations.delete(id) }
        throw error
      }
    })
    this.activations.set(id, { controller, resources, ready })
    return ready
  }

  deactivate(id: Id): Promise<void> {
    if (this.closing) return this.closing
    if (this.cleanupFailures.has(id)) return Promise.reject(this.cleanupFailures.get(id))
    for (const owner of this.activations.keys()) {
      if (this.definitions.get(owner)?.requires?.includes(id)) {
        return Promise.reject(new Error(`Extension ${id} is required by ${owner}`))
      }
    }
    return this.release(id)
  }

  private release(id: Id): Promise<void> {
    const pending = this.stopping.get(id)
    if (pending) return pending
    const entry = this.activations.get(id)
    if (!entry) return Promise.resolve()
    this.active.delete(id)
    const stop = Promise.resolve().then(async () => {
      await Promise.allSettled([entry.ready])
      if (this.cleanupFailures.has(id)) throw this.cleanupFailures.get(id)
      try { await entry.resources.disposeAsync() }
      catch (error) {
        this.cleanupFailures.set(id, error)
        throw error
      }
    }).finally(() => {
      this.activations.delete(id)
      this.stopping.delete(id)
    })
    this.stopping.set(id, stop)
    entry.controller.abort()
    return stop
  }

  shutdown(): Promise<void> {
    this.closing ??= Promise.resolve().then(async () => {
      const pending = [...this.activations.keys()].filter(id => !this.active.has(id))
      await Promise.allSettled(pending.map(id => this.release(id)))
      for (const id of [...this.active.keys()].reverse()) {
        await Promise.allSettled([this.release(id)])
      }
      if (this.cleanupFailures.size) throw new AggregateError(this.cleanupFailures.values(), 'Extension shutdown failed')
    })
    return this.closing
  }
}
