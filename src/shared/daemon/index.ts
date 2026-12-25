/**
 * `shared/daemon` 轻量入口：只承载启动热路径可安全静态导入的身份、健康与生命周期定义。
 *
 * 严禁在此处值导出 `./protocol`：完整线协议会连带加载全部业务域 zod 协议与 effect，
 * 需要协议值（schema / 常量 / 方法表）的调用方必须直接导入 `shared/daemon/protocol`。
 * 协议类型仍以 `export type *` 方式透出，类型导入在编译后完全擦除，不进入运行时闭包。
 * 该约束由 `scripts/check-architecture.mjs` 的 STATIC_CLOSURE_RULES 与产物门禁共同守护。
 */
export * from './identity'
export * from './health'
export * from './lifecycle'
export * from './api'
export type * from './protocol'
