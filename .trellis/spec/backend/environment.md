# crux 环境与数据目录

## 适用范围

桌面 GUI、启动器、daemon、控制和维护进程在装配业务模块前确定配置根。团队服务独立解析数据目录。目录表见[数据与清理](../../../docs/storage.md)。

## 程序入口

- `resolveProfileRoot(legacy, mode, appPath, claim)` 解析 Windows 默认根。仅 GUI 或启动器可以认领缺少工作副本标识的开发目录。
- `profilePaths(root, mode)` 提供 `runtime`、`state`、`logs`、`cache` 和 `compileCache`。创建受管子目录使用 `profileDirectory(root, target, true)`，只读探测传 `false`。
- `teamDataDirectory(env)` 提供团队数据根。`externalDataDirectory(input)` 检查绝对路径及实际祖先。
- `withTemporaryPrompt(text, send)` 在回调结束时回收指令。临时角色使用 `createRoleSession(root, role)`。构建占用标记由 `useBuild(checkout)` 注册。

## 输入与输出

原生显式配置优先于 Electron 的 `--user-data-dir`，两者均优先于默认根。环境取自打包状态。后台使用宿主注入的同一根。禁止业务模块在导入阶段确定用户目录或打开数据库。

开发目录依据工作副本真实路径摘要选择。历史根同时有两个环境时归正式版。旧开发租约与工作副本标识不能跨副本复用。旧日志和模型缓存只从对应配置根兼容读取。

## 失败处理

| 条件 | 动作 |
| --- | --- |
| 目录越界、受管子目录重定向、工作副本标识损坏 | 拒绝使用，保留原目录 |
| 临时项目归属不明、进程仍在运行、目录身份变化 | 跳过回收 |
| 长期凭据无法加密、回读失败或密文损坏 | 保留原件，停止接入服务 |
| 内网缺少 `TEAM_DATA_DIR`、目录落入 Git 工作区、默认位置与旧库冲突 | 终止启动，显式选择外部目录 |
| 备份源不存在或实例身份变化 | 中止备份，禁止创建替代库 |

## 例子

同一副本重启复用配置。第二个副本使用独立开发目录。团队服务从仓库根和包目录启动均应选择同一个外部数据库。旧库存在时不得按启动位置重新建库。

## 验证

执行 `npm run check:all` 和受影响包的隔离构建。在系统 TEMP 核对新旧配置、目录链接、跨工程同名任务、活动进程、异常退出、凭据轮换、缺库备份和恢复。用户数据库和日常输出不参与验证。

## 路径选择

禁止在服务中拼接 `process.cwd() + '/team-data'` 或直接读取 `app.getPath('userData')`。团队入口传入已验证的 `config.dataDir`，桌面通过平台模块注入路径。

## Worker 产物

邻位 worker 在 `electron.vite.config.ts` 的 `WORKER_TARGETS` 登记。打包时由 `electron-builder.yml` 的 `asarUnpack` 解包 `out/main/*-worker.js`。使用 `neighborWorkerFile(file, envKey)` 解析实际路径，优先读取环境覆盖，再将安装包路径中的 `app.asar` 转为 `app.asar.unpacked`。用随包可执行文件的 Node 模式验证，探针和输出只放在系统 TEMP。

## Isolated build verification

`scripts/desktop-output.mts` selects one output root for Vite, role bundles,
workers, engines and prepared resources. Development uses `out/`. Production
commands allocate `dist/desktop/<id>/out/` and publish `current.json` only
after the required files and content digest are verified. `dist:dir` and
`dist` use their own build ID for `release/<id>/` and verify their input again
after packaging. A failed command must leave the previous pointer untouched.
Never select a packaging input by reading the current pointer.

- Run verification builds from a physical OS TEMP source copy containing its
  own copied `electron.vite.config.ts`. Resolve the build configuration from that
  copy; do not import, link or pass the original repository configuration.
  Dependency reuse must not redirect configuration or output paths into the
  original workspace.
- Before building, resolve every custom output root and require it to remain
  under the TEMP copy. Keep the daily profile, processes and build outputs
  outside the verification write set.
- Record relative paths and SHA-256 values for `out/`, `dist/desktop/`, both
  team package `dist/` directories and `release/` separately in each copy.
  Verify that no output file IDs are shared. Check for concurrent writers if
  the daily baseline changes. Recheck against a stable baseline without
  changing the daily files or stopping their owners.
- If an output escaped isolation, stop further builds and preserve the changed
  bytes. Restore only from verified original snapshots or a coherent historical
  build with matching original entry/role evidence. A previous test build is not
  the daily baseline. Distinguish exact original-hash restoration from recovery
  of corresponding dependencies without an original per-file hash.
- Verify restored entrypoints and their role/worker/renderer dependencies;
  restoring an entrypoint alone does not establish a usable build. Do not
  mirror-delete extra files or restart daily processes to test restoration.

Wrong: build from the original checkout with only `--outDir <TEMP>`.
Correct: build using the copied configuration inside the physical TEMP source
tree, then verify that the original output manifest did not change.

An independent Windows acceptance app must use the current user's normal
Windows environment, not inherit another coding host's private launch markers,
session identifiers or tool pipes. Obtain that environment from Windows for the
same user; retain the app's explicit profile, selected engine and provider
configuration. Never change global environment settings or weaken the engine's
sandbox/approval policy to repair a launcher mismatch. A small read-only native
command through the selected engine must succeed before a paid implementation
run; a version probe outside the engine's command executor is insufficient.
