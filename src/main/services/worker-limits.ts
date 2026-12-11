import { Worker, type ResourceLimits, type WorkerOptions } from 'node:worker_threads'

/**
 * V8 在 x64 平台上默认给每个工作线程保留 512 MB CodeRange；
 * 主进程各业务 Worker 的 JIT 代码体量远低于 64 MB，统一收口可显著降低虚拟地址与常驻开销。
 */
export const DEFAULT_WORKER_CODE_RANGE_MB = 64

/** 将 Worker 新生代封顶 8 MB（每半区 4 MB），避免突发解析/写入后长期保留数十 MB 新生代空隙。 */
export const DEFAULT_WORKER_MAX_YOUNG_GENERATION_MB = 8

/** Electron 主进程与其工作线程共享 4 GB V8 指针压缩笼；单 Worker 老生代封顶 256 MB 防止拖垮主进程。 */
export const DEFAULT_WORKER_MAX_OLD_GENERATION_MB = 256

export const DEFAULT_WORKER_RESOURCE_LIMITS: Readonly<ResourceLimits> = Object.freeze({
  codeRangeSizeMb: DEFAULT_WORKER_CODE_RANGE_MB,
  maxYoungGenerationSizeMb: DEFAULT_WORKER_MAX_YOUNG_GENERATION_MB,
  maxOldGenerationSizeMb: DEFAULT_WORKER_MAX_OLD_GENERATION_MB
})

/**
 * 创建带统一 V8 内存上限的 `worker_threads.Worker`。
 * 默认应用 64 MB CodeRange / 8 MB 新生代 / 256 MB 老生代，调用方可通过 `options.resourceLimits` 覆盖任意项，
 * 并完整透传 `workerData`、`env` 等全部原生选项。
 */
export function createBoundedWorker(filename: string | URL, options?: WorkerOptions): Worker {
  const resourceLimits: ResourceLimits = {
    ...DEFAULT_WORKER_RESOURCE_LIMITS,
    ...options?.resourceLimits
  }
  return new Worker(filename, {
    ...options,
    resourceLimits
  })
}
