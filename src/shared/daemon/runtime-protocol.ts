import type { z } from 'zod'
import { RUNTIME_BODY_METHOD_NAMES, RUNTIME_MUTATING_METHOD_NAMES } from './method-manifest'
import { runtimeControlPayloads, runtimeControlResults, runtimeWireSchema } from './wire'

/** Business methods carry the same bounded envelope in both directions. Their owner validates the decoded body. */
const bodyEnvelopes = Object.fromEntries(RUNTIME_BODY_METHOD_NAMES.map(name => [name, runtimeWireSchema])) as
  Record<(typeof RUNTIME_BODY_METHOD_NAMES)[number], typeof runtimeWireSchema>

export const runtimeRequests = { ...bodyEnvelopes, ...runtimeControlPayloads }
export const runtimeResults = { ...bodyEnvelopes, ...runtimeControlResults }
export type RuntimeMethod = keyof typeof runtimeRequests
export type RuntimeRequest<M extends RuntimeMethod> = z.input<(typeof runtimeRequests)[M]>
export type RuntimeResult<M extends RuntimeMethod> = z.infer<(typeof runtimeResults)[M]>
export const RUNTIME_MUTATING_METHODS: readonly RuntimeMethod[] = RUNTIME_MUTATING_METHOD_NAMES
