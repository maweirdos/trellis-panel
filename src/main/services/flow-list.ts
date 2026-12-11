import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FlowDef, FlowSummary } from '../../shared/types'

export function flowsDir(root: string): string {
  return join(root, '.trellis', 'flows')
}

function summarize(def: FlowDef, path: string): FlowSummary {
  return {
    id: def.id,
    name: def.name,
    description: def.description,
    phaseCount: def.phases.length,
    stepCount: def.phases.reduce((n, p) => n + p.steps.length, 0),
    inputNames: (def.inputs ?? []).map((i) => i.name),
    updatedAt: def.updatedAt ?? 0,
    path
  }
}

export function listFlows(root: string): FlowSummary[] {
  const dir = flowsDir(root)
  const out: FlowSummary[] = []
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.flow.json')) continue
    try {
      const def = JSON.parse(readFileSync(join(dir, name), 'utf-8')) as FlowDef
      if (!def?.id || !Array.isArray(def.phases)) continue
      out.push(summarize(def, join(dir, name)))
    } catch {
      // 单个损坏文件跳过
    }
  }
  return out
}

export function readFlow(root: string, id: string): FlowDef | null {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return null
  const p = join(flowsDir(root), `${id}.flow.json`)
  if (!existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, 'utf-8')) as FlowDef
  } catch {
    return null
  }
}
