import type { ZodType } from 'zod'
import { TeamServiceError } from './errors'

export function createStoredDecoder(message: string) {
  return function decode<T>(schema: ZodType<T>, value: unknown): T {
    try {
      return schema.parse(typeof value === 'string' ? JSON.parse(value) : value)
    } catch {
      throw new TeamServiceError('CORRUPT_STORE', message, 503)
    }
  }
}
