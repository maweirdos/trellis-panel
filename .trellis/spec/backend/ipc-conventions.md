# IPC 约定（主进程 ↔ preload）

> 决策依据：TPD-001 / TPD-002 / TPD-003 / TPD-004。改动 IPC 相关代码前必读。

## 三原则

1. **命名**：通道一律 `<domain>:<action>`，且必须先在 `src/shared/ipc-channels.ts` 登记
   （`ipcInvoke` / `ipcEvent` 两节）。主进程侧只准通过 `src/main/ipc/registry.ts` 的
   `handle/on` 注册（dev 下未声明通道直接抛错）；preload 只引用常量。
2. **错误码**：失败响应必须经 `ipcFail(code, error, extra?)` 构造（`src/shared/ipc-errors.ts`），
   `{ok:false}` 无 `code` 视为缺陷。渲染层可按 `code` 分支；缺 `code` 的旧数据按 legacy 兼容。
3. **事件流**：长任务（进程输出、进度）用成对事件通道 `<domain>:output` / `<domain>:done`
   + `runId` 关联推送（参照 cli 域实现），禁止用单次巨型 invoke 响应承载流式数据。
   通用广播走 `broadcastToWindows(channel, payload)`，项目快照走 `broadcastProjectSnapshot(snapshot, changedTasks?)`，channel 取 `ipcEvent`。

托盘、生命周期确认、退出确认和文档预览的通道定义在 `src/shared/contracts/window-channels.ts`，由 `ipc-channels.ts` 汇总。四个辅助窗口各有独立脚本，只导入所需的轻量通道和类型。新增入口同步登记 `src/main/platform/preload-entries.mts`，通过 `windowPreferences` 装配，禁止关闭沙箱或暴露通用发送接口。

The Electron preload must initialize Zod with `jitless: true` before importing IPC
schemas. Zod's generated object parser can fail when a `contextBridge` call runs
under the document's Content Security Policy. Exercise schema-backed methods in
the actual window with context isolation and the production CSP enabled.

## 主进程三层结构

```
src/main/index.ts      # 薄壳：窗口/托盘/快捷键/更新器/生命周期/深链（TPD-004）
src/main/state.ts      # 项目态 + 跨域助手（sendSnapshot/findTask/openProjectAt/createTaskRecord…）
src/main/ipc/
  ├── registry.ts      # handle/on 包装器（唯一允许触碰 ipcMain 的地方）
  ├── deps.ts          # WindowDeps：窗口能力注入
  ├── index.ts         # registerIpc(deps) 总装
  └── <domain>.ts      # 一域一文件：project/tasks/todo/files/git/report/channels/studio/
                       # knowledge/weknora/gateway/ai/planning/settings/cli/bridge/jira/
                       # gitlab/httpapi/window
```

新 handler 的路径：`ipc-channels.ts` 登记通道 → 建或选 `<domain>.ts` → `handle(ipcInvoke.x.y, …)`
→ 失败路径一律 `ipcFail`。禁止：在 services 里直接 `ipcMain.handle`；在域模块间互相 import
（共享逻辑下沉 state.ts 或 service）。

## 事件源（供外部协议复用）

产生"外部工具关心的状态变更"时（如快照刷新、网关调用），除 IPC 广播外同步追加一条
`accessEventLog.append(type, summaryPayload)`（`src/main/services/access/event-log.ts`）——
只发摘要不发全量，外部客户端按游标增量拉取，需要全量时再读 session。

## 项目同步与本地文档检索

### 适用范围

主进程持有当前项目完整快照。主窗口可接收已确认版本之后的任务变更。辅助窗口和外部事件接收方沿用原有全量通知范围。文档检索只读当前项目。

### 调用接口

- `syncProjectSnapshot('read' | 'detach' | cursor)` 读取当前快照、注销订阅或确认版本。`onSnapshotUpdated` 接收全量，`onSnapshotDelta` 接收 `ProjectSnapshotDelta`。类型见 [project-snapshot.ts](../../../src/shared/project-snapshot.ts)。
- `docsSearch(query, group, requestId?)` 的 `group` 取 `all`、`spec` 或 `workspace`。`cancelDocsSearch(requestId)` 只取消发起窗口仍在执行或排队的同一 UUID 请求。

### 版本和资源边界

- `cursor` 包含 `projectRoot`、`projectGeneration`、`revision` 和 `documentsRevision`。每次打开和关闭都推进项目代次。增量的 `baseRevision` 必须等于当前版本，下一版本恰好加一，文档版本保持不变。逐项核对 `index`、`path` 和 `dirName` 后替换任务，复用其他对象。
- 原生文件事件按 45 毫秒合并，最长等待 300 毫秒。显式写入立即发布。只重读已知任务目录，文件事件同时触发阅读器和材料通知。单次增量最多 32 条且 JSON 不超过 256 KiB。完整扫描刷新文档版本。
- 检索按标题命中优先、修改时间降序和原枚举次序返回前 60 条，单文件上限 512 KiB。空查询只读预览。工作线程仅保留有界内存缓存，命中后复查读取权限和文件版本。字符过滤器只能排除确定不匹配的正文。空闲 30 秒、切项目或后台回收时释放闲置线程。
- 阅读器按工作区、任务、规范路径及内容版本复用结果，最多 16 条，估算总量 8 MiB、单条 2 MiB。超过缓存预算仍按原 5 MiB 读取上限返回内容或诊断。保留阅读基线和监听租约。

### 校验和恢复

| 条件 | 处理 |
| --- | --- |
| 非可信主窗口文档确认快照 | `E_DENIED` |
| 路径不明、任务结构变化、归档或解析失败 | 完整核对项目 |
| 增量缺口、基线不符或未知版本 | 重新读取完整快照。主进程等待确认超过 2 秒时为仍有效的同一文档补发当前全量 |
| 检索期间文档版本变化 | 同一项目代次、窗口和请求可补读一次。再变更返回 `E_CONFLICT` |
| 检索被替代、窗口重载或项目切换 | 取消旧请求，禁止旧结果回填 |
| 检索排队已满、线程中断或超时 | 分别返回 `E_BUSY`、`E_IO`、`E_TIMEOUT`。其他窗口排队请求继续执行 |

### 场景

编辑一个任务只替换对应记录。新窗口首次读取完整快照。关闭后重新打开同一路径时，旧窗口返回的待办、检索结果和快照均不可覆盖当前项目。

### 验证

在系统 TEMP 用同一项目对照增量和完整扫描，覆盖同时间同大小替换、重命名、归档、乱序、丢包、重载及撤权。核对中英文子串、组合输入、摘要标记、排序、跨窗口取消和线程重开。运行 `npm run check:acpx`、`npm run check:architecture`、`npm run typecheck`、`npm run check:ui` 和隔离副本的 `npm run build`。

### 失效判定

禁止只凭目录路径接纳迟到的响应。先核对项目代次和请求身份，再核对本次读取依赖的版本。任务变化不能触发无关文档重查。

### ACP history and recovery IPC

History list/session/events/retry and explicit model recovery channels are registered in `src/shared/ipc-channels.ts`, validated at the main-process boundary and exposed through preload. The renderer supplies no trusted project root; main derives it from current project state and rejects foreign roots, malformed cursors and stale connection generations with `ipcFail`.

History summaries omit transcript bodies and attachment base64. Event pages carry opaque archive cursors and coverage/persistence facts. Live permission snapshots use the existing ACP state path and are the only source of actionable request IDs; a page read must never recreate a resolver. See [ACP archive and recovery contracts](acp-runtime.md#8-conversation-history-archive-and-explicit-model-recovery).

### Local document opening IPC

`ipcInvoke.shell.openLocalDocument` (`shell:openLocalDocument`) accepts only an
untrusted href and returns `Promise<{ ok: true } | IpcFail>`. The files handler
captures the current project root in main; no renderer root is accepted.
See [local document links](local-document-links.md) for the extension/root fences,
canonical-file checks, OS dispatch and complete failure matrix. This route does
not expand `openExternal` or app-window navigation to arbitrary local documents.

## Floating task companion window actions

### 1. Scope / trigger

Use these routes for the floating task companion's main-panel and quick-note
actions. Window creation stays in `main/index.ts`; navigation reuses the existing
project-scoped `pushFocusTask` delivery rather than adding renderer navigation state.

### 2. Signatures

```ts
openMainTask(projectRoot: string, taskDir: string): Promise<{ ok: true } | IpcFail>
showQuickTodo(): Promise<void>
```

The invoke channels are `win:openTask` and `quicktodo:show`. They are registered
through the common IPC registry and exposed by preload's `window.crux` API.

### 3. Contracts

- The renderer's root is an expected owner, not permission to switch projects.
  Main compares it with the current root and resolves an exact `dirName` from
  that root's current `snapshot.tasks`. The existing main-panel focus route does
  not support archived targets; neither archived records nor suffix matches qualify.
- Show the main window, then recheck root and project generation before queuing
  task focus. Existing cold-start pending-focus handling owns later delivery.
- Showing quick notes reuses/creates its existing window, shows and focuses it,
  and sends `quickTodoShown`. It never hides an already visible note window.
  The global shortcut retains its separate toggle behavior.
- After five hidden minutes or a resource reclamation request, quick notes may
  send `win:close` only with a persisted matching draft, default priority,
  no active composition and no pending save or delete. Main must recheck the
  trusted document, hidden state and exit guards before releasing the window.
- Task materials come from real snapshot artifacts. File names/existence/mtime
  do not prove approval, numbered publication versions or successful QA. The local
  phase is not a Jira testing/publication receipt. Keep document opening on its
  existing authorized reader path.
- Card bounds are shared in `shared/floating-window.ts`: default 400x380,
  minimum 360x320. Pill bounds remain 440x64, minimum 360x64.

### 4. Validation / error matrix

| Condition | Outcome |
| --- | --- |
| No current project | `E_NO_PROJECT`; no task focus |
| Missing/non-string root or task; path separators or parent segments | `E_INVALID_ARG` |
| Expected/snapshot root differs, or generation changes while showing main | `E_CONFLICT`; no task focus |
| Removed/archived task or suffix-only match | `E_NOT_FOUND`; do not show main |
| Main-window show fails | `E_UNKNOWN` with visible error text |
| Quick-note show fails | Invoke rejects; caller presents the error |

### 5. Good / base / bad cases

Good: a task viewed in the floating window opens that exact task in main. Base:
showing notes twice leaves them visible. Bad: focusing a same-named foreign task,
switching projects implicitly, or inferring company acceptance from a local phase.

### 6. Validation

Run `npm run typecheck`, `npm run build` and `npm run check:ui`. Verify exact window ownership, structured rejections, generation changes, note show-versus-toggle and shared bounds through real handlers, registry and preload. Inspect materials/subtasks, footer alignment and theme/font layouts in the actual renderer. Keep any scripted checks in OS TEMP; simulated OS calls do not establish native focus or stacking.

### 7. Wrong vs correct

Wrong: a footer invokes the global shortcut toggle or navigates using a task title.
Correct: invoke `showQuickTodo` or `openMainTask` with the current root and exact
task directory, handling real failures without claiming success in another scope.

## Windows tray menu

### Scope

Windows right-click opens one transparent `mode=tray` window on the icon’s display. Other platforms retain their native menu. The main window owns business data, navigation and exit authorization.

### Signatures

`src/shared/tray-menu.ts` defines `TrayWorkspaceApi` on `window.crux.tray` and `TrayMenuApi` on `window.trayMenu`. The tray preload exposes only `onState`, `ready`, `painted` and `act`.

### Contracts

Create one menu window on tray hover or right-click. `tray:request` with `prewarm` loads modules only. It must not start subscriptions, read workspace data or open a menu. Release the hidden window after 15 seconds of hover-only inactivity or 60 seconds after closing. Recheck the window identity, visibility, opening request and pending action before release. Memory pressure may release an idle window immediately. Detach timers on disposal.

Each opening sends `tray:request` with a new positive ID. The main renderer answers `tray:publish` with that ID and a bounded summary of up to 50 spaces, 4 activities, 3 unread threads and 30 engines. Exclude transcript bodies, commands and credentials. Skip the tray in application broadcasts. Show the window only after `tray:painted` matches the opening.

Wait at most 32 ms for the current summary before sending the menu with `workspace: null`. Never reuse a previous summary. Until the matching reply arrives, allow only `chat`, `settings`, `runtimes` and `exit` through the main renderer. Main-process actions retain their normal guards.

Send `engines[].status` as a code from `trayWorkspaceSchema`. `detected` means an installed engine awaits verification. `configured` means a custom runtime has a command. Neither implies `ready`. The tray renderer owns labels and indicators.

Send `tray:workspace-action` before `tray:request` with ID `0` releases subscriptions. Closing sends `null` on `tray:menu-state`. Revalidate the workspace, member and target before navigation. Route exit through the main window’s `appQuit()` and service operations through `createDaemonTray`.

### Validation and errors

| Condition | Behavior |
| --- | --- |
| Foreign document, child frame, malformed data, stale ID or hidden menu action | Drop the message without side effects |
| Main renderer detached, load failure or no paint within 2.5 seconds | Open the native fallback |
| Unverified service owner or pending action | Keep lifecycle controls disabled |

### Cases

An engine selection survives a cold page load. An empty workspace shows the command palette. An obsolete notification cannot mark another workspace’s thread as read.

### Verification

Run `npm run typecheck`, `npm run check:ui` and `npm run build`. Use an isolated Electron profile in OS TEMP to exercise both cascade directions, diagonal pointer travel, gap pauses, keyboard return, focus loss, stale IDs and fallback. Test the hidden-icons area and taskbar on Windows.

### Navigation boundary

`did-start-loading` also covers child frames. Invalidate the main renderer attachment only for a main-frame navigation that replaces the document, renderer loss, detach or window closure.
