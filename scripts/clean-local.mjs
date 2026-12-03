/**
 * Crux 本地工作区与测试临时产物安全清理脚本。
 *
 * 用法：
 *   node scripts/clean-local.mjs             # 清理临时调试/测试垃圾 + 超过 24h 的系统 TEMP 残留
 *   node scripts/clean-local.mjs --all       # 同时清理 release/ 与 out/ 可再生打包构建产物
 *   node scripts/clean-local.mjs --dry-run   # 仅预览清理目标与释放体积，不执行删除
 *   node scripts/clean-local.mjs --temp-all  # 立即清理系统 TEMP 下全部 crux-/tpanel-/trellis- 残留
 */
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = new Set(process.argv.slice(2))
const dryRun = args.has('--dry-run')
const cleanAll = args.has('--all')
const cleanAllTemp = args.has('--temp-all')

const REPO_ROOT = realpathSync.native(resolve(dirname(fileURLToPath(import.meta.url)), '..'))
const TEMP_ROOT = realpathSync.native(resolve(tmpdir()))
const ONE_DAY_MS = 24 * 60 * 60 * 1000
const TEMP_PREFIXES = ['crux-', 'tpanel-', 'trellis-']

function normalizeKey(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

/** 校验目标路径非空、位于预期根目录下且不存在符号链接越界，校验失败立即中止。 */
function assertOwnedTarget(root, targetPath) {
  if (typeof root !== 'string' || !root.trim() || !isAbsolute(root)) {
    throw new Error(`Invalid boundary root: ${String(root)}`)
  }
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error('Empty cleanup target path')
  }
  const canonicalRoot = realpathSync.native(resolve(root))
  const resolved = resolve(canonicalRoot, targetPath)
  const rel = relative(canonicalRoot, resolved)
  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Refusing target outside boundary (${canonicalRoot}): ${resolved}`)
  }
  const parentDir = dirname(resolved)
  if (!existsSync(parentDir)) {
    throw new Error(`Parent directory missing for target: ${resolved}`)
  }
  const parentReal = normalizeKey(realpathSync.native(parentDir))
  const rootKey = normalizeKey(canonicalRoot)
  if (parentReal !== rootKey && !parentReal.startsWith(rootKey + sep)) {
    throw new Error(`Refusing symlink-escaped target: ${resolved}`)
  }
  return resolved
}

function measureEntry(targetPath) {
  let bytes = 0
  let files = 0
  let st
  try {
    st = lstatSync(targetPath)
  } catch {
    return { bytes: 0, files: 0 }
  }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    return { bytes: st.size, files: 1 }
  }
  const stack = [targetPath]
  while (stack.length > 0) {
    const current = stack.pop()
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isSymbolicLink()) {
        files += 1
        continue
      }
      if (entry.isDirectory()) {
        stack.push(full)
      } else {
        try {
          bytes += statSync(full).size
          files += 1
        } catch {
          // 忽略已被并发移除的条目
        }
      }
    }
  }
  return { bytes, files }
}

function collectRepoTargets() {
  const candidates = [
    '.shots',
    '.omo',
    'tmp',
    'node_modules/.cache/trellis-panel'
  ]

  for (const entry of readdirSync(REPO_ROOT, { withFileTypes: true })) {
    if (entry.name.startsWith('.tmp-') || /^\.cdp-shot.*\.png$/i.test(entry.name)) {
      candidates.push(entry.name)
    }
  }

  const zcodeDir = join(REPO_ROOT, '.zcode')
  if (existsSync(zcodeDir)) {
    for (const entry of readdirSync(zcodeDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('tmp-')) {
        candidates.push(join('.zcode', entry.name))
      }
    }
  }

  if (cleanAll) {
    candidates.push('release', 'out')
  }

  return [...new Set(candidates)]
    .map((rel) => ({ label: rel.replace(/\\/g, '/'), abs: assertOwnedTarget(REPO_ROOT, rel) }))
    .filter((item) => existsSync(item.abs))
}

function collectTempTargets() {
  const now = Date.now()
  const items = []
  let entries
  try {
    entries = readdirSync(TEMP_ROOT, { withFileTypes: true })
  } catch {
    return items
  }
  for (const entry of entries) {
    const lower = entry.name.toLowerCase()
    if (!TEMP_PREFIXES.some((prefix) => lower.startsWith(prefix))) continue
    const abs = assertOwnedTarget(TEMP_ROOT, entry.name)
    let st
    try {
      st = lstatSync(abs)
    } catch {
      continue
    }
    if (!cleanAllTemp && now - st.mtimeMs < ONE_DAY_MS) continue
    items.push({ label: `%TEMP%/${basename(abs)}`, abs })
  }
  return items
}

function main() {
  const repoTargets = collectRepoTargets()
  const tempTargets = collectTempTargets()
  const allTargets = [...repoTargets, ...tempTargets]

  if (allTargets.length === 0) {
    console.log(dryRun ? '[dry-run] 工作区与系统临时目录均已干净，无需清理。' : '工作区与系统临时目录均已干净，无需清理。')
    return
  }

  let freedBytes = 0
  let removedFiles = 0
  const skipped = []
  for (const item of allTargets) {
    const stats = measureEntry(item.abs)
    const mb = (stats.bytes / 1024 / 1024).toFixed(2).padStart(8)
    if (dryRun) {
      freedBytes += stats.bytes
      removedFiles += stats.files
      console.log(`[dry-run] WILL REMOVE ${item.label.padEnd(44)} ${mb} MB (${stats.files} files)`)
    } else {
      try {
        rmSync(item.abs, { recursive: true, force: true, maxRetries: 2, retryDelay: 120 })
        freedBytes += stats.bytes
        removedFiles += stats.files
        console.log(`REMOVED ${item.label.padEnd(44)} ${mb} MB (${stats.files} files)`)
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'ERR'
        if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
          skipped.push(`${item.label} (${code}: 正被进程占用，关闭运行中的开发进程后重试)`)
          console.warn(`SKIPPED ${item.label.padEnd(44)} ${code} (in use)`)
        } else {
          throw error
        }
      }
    }
  }

  const totalMb = (freedBytes / 1024 / 1024).toFixed(2)
  console.log(`\n${dryRun ? '[dry-run] 预计可释放' : '清理完成，共释放'} ${totalMb} MB（${removedFiles} 个文件）。`)
  if (skipped.length > 0) {
    console.log('\n以下条目因被进程占用已跳过：')
    for (const s of skipped) console.log(`  - ${s}`)
  }
}

main()
