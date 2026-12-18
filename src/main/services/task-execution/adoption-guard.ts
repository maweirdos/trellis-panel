import { randomUUID } from 'node:crypto'
import { acquireWorkcopyUse, assertWorkcopyUse, releaseWorkcopyUse } from '@main/services/workcopy-use/client'
import { resolveWorkcopy } from '@main/services/workcopy-use/identity'
import type { WorkcopyLease } from '@shared/workcopy-use'

/** A parent tree-change lease also fences all nested consumers and writers. */
export async function withTreeChanges<T>(
  roots: string[],
  guard: () => void,
  run: (check: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const held = new Map<string, WorkcopyLease>()
  const check = async (): Promise<void> => {
    await Promise.all(Array.from(held, ([root, lease]) => assertWorkcopyUse(root, lease)))
    guard()
  }
  let failure: unknown
  try {
    for (const root of roots) {
      guard()
      const generation = randomUUID()
      held.set(root, await acquireWorkcopyUse(root, {
        kind: 'tree-change', expected: resolveWorkcopy(root),
        owner: { kind: 'git', id: generation, generation, label: '任务工作树操作' },
      }))
    }
    guard()
    return await run(check)
  } catch (error) {
    failure = error
    throw error
  } finally {
    const releases = await Promise.allSettled(Array.from(held, ([root, lease]) => releaseWorkcopyUse(root, lease, 'settled')))
    if (releases.some(result => result.status === 'rejected')) {
      const outcome = failure instanceof Error ? failure.message : '操作已执行，请核对结果。'
      throw new Error(`${outcome} 工作副本占用释放待核对。`, { cause: failure })
    }
  }
}
