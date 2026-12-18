import { setImmediate as yieldIO } from 'node:timers/promises'
import { readSource } from '@main/services/trellis-import/lib/files'
import { ProjectImportError, type NativeImportIdentity } from '@main/services/trellis-import/types'
import { getNativeBaselineConversion } from '@main/services/workflow-cutover/connectors'
import { fileDigest } from '@main/services/workflow-cutover/files'
import { nativeProviderSettings, isNativeProviderHookSource } from '@main/services/workflow-cutover/provider-hooks'
import type { CutoverManifest } from '@shared/team-cutover'
import type { ImportAsset, ImportPreview } from '@shared/team-import'
import type { MigrationView } from '@shared/trellis-migration'
import { isInventoryMetadata } from './discovery'

type Conversion = CutoverManifest['conversions'][number]
export interface ReviewedSources {
  changes: Conversion[]
  rows: MigrationView['conversions']
}

function implementation(asset: ImportAsset, bytes: Buffer): Conversion['implementation'] | null {
  if (['AGENTS.md', 'CLAUDE.md'].includes(asset.relativePath)) return 'platform-root-v1'
  if (asset.kind === 'hook' && (nativeProviderSettings(asset.relativePath, bytes) || isNativeProviderHookSource(asset.relativePath, bytes))) return 'platform-hook-v1'
  return getNativeBaselineConversion(asset.relativePath, bytes)
}

/** Installation eligibility still requires a fresh native proposal against the whole inventory. */
export async function reviewSources(identity: NativeImportIdentity, preview: ImportPreview): Promise<ReviewedSources> {
  const changes: Conversion[] = [], rows: MigrationView['conversions'] = []
  for (const asset of preview.assets) {
    if (['task', 'context', 'material', 'spec'].includes(asset.kind)) continue
    const { itemKey, relativePath, sourceDigest } = asset
    if (isInventoryMetadata(relativePath)) {
      rows.push({ itemKey, action: '仅在本机核对版本', supported: true })
      continue
    }
    await yieldIO()
    const bytes = readSource(identity, relativePath)
    if (fileDigest(bytes) !== sourceDigest) throw new ProjectImportError('IMPORT_SOURCE_CHANGED', '工程文件已变动，请重新预览。')
    const kind = implementation(asset, bytes)
    if (kind) changes.push({ itemKey, sourceDigest, implementation: kind, targetPath: relativePath })
    const action = kind === 'platform-root-v1' ? '核对托管段，保留段外说明'
      : kind === 'platform-hook-v1' ? '核对标准 Hook 和原生接入'
        : kind === 'platform-workflow-v1' ? '替换旧流程入口'
          : kind === 'removed-dispatch-v1' ? '备份并停用旧脚本'
            : asset.kind === 'agent' ? '角色缺少对应的 Crux 岗位，暂不能接管'
              : asset.kind === 'configuration' ? '配置归属待核对，暂不能接管' : '需要核对自定义行为，暂不能接管'
    rows.push({ itemKey, action, supported: Boolean(kind) })
  }
  return { changes, rows }
}
