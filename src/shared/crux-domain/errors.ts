export class CruxError extends Error {}

export function fail(message: string): never {
  throw new CruxError(message)
}
