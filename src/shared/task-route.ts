import { z } from 'zod'

// The main process supplies the origin, query and headers from a live task binding.
export const routePathSchema = z.string().min(2).max(512)
  .regex(/^\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)*$/)
  .refine(path => !/(?:^|\/)(?:health(?:z)?|livez?|readyz?|readiness|liveness|metrics|actuator)(?:\/|$)/i.test(path))

const nodeId = z.string().min(1).max(8192)
export const traceRouteSchema = z.strictObject({
  action: z.literal('traceRoute'),
  sessionId: z.string().min(1).max(256),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  nodeId, runId: z.string().uuid(),
  entryId: nodeId,
  fallbackId: nodeId.optional(),
  path: routePathSchema,
  servicePath: routePathSchema.optional(),
  mode: z.enum(['send', 'prepare', 'read']),
  requestId: z.string().uuid().optional(),
}).refine(input => (input.mode === 'read') === !!input.requestId)
export type TraceRouteRequest = z.infer<typeof traceRouteSchema>

export const routeTraceSchema = z.strictObject({
  requestId: z.string().uuid(),
  entryId: nodeId,
  path: routePathSchema.optional(),
  servicePath: routePathSchema.optional(),
  outcome: z.enum(['target', 'shared', 'multiple', 'missing', 'unavailable']),
  observedRunId: z.string().uuid().optional(),
  status: z.number().int().min(100).max(599).optional(),
})
export type RouteTrace = z.infer<typeof routeTraceSchema>
export type RouteChallenge = { requestId: string; expiresAt: number }
