# crux 本机接入协议（TPAP）v1

## 1. 定位与边界

crux 启用本地接入后，编辑器插件、CLI 和其他客户端可以通过 HTTP/JSON 执行以下操作。

- 感知面板当前打开的项目与任务状态（读）；
- 检索项目 spec / 任务上下文 / 网关知识（读）；
- 经 MCP 知识网关调用工具（受控写）；
- 订阅状态变更事件（游标增量拉取）。

服务仅监听 `127.0.0.1`。只读 Web 看板的 `lanAccess` 开关不影响此服务。

## 2. 资源模型

| 资源 | 端点 | 方法 | 语义 |
|---|---|---|---|
| host | `/tpap/v1/host` | GET | 面板身份、协议版本、当前项目、能力表 |
| session | `/tpap/v1/session` | GET | 当前项目完整快照（任务、归档、元信息） |
| events | `/tpap/v1/events?cursor=` | GET | 持久事件增量拉取（见 §4） |
| tools | `/tpap/v1/tools` | GET | 网关工具清单（名称/参数/安全规则） |
| tool call | `/tpap/v1/tools/call` | POST | 执行网关工具（**变更类**，见 §5） |
| spec | `/tpap/v1/spec/read` | POST | 读 `.trellis/spec/` 规范文档（读） |
| task | `/tpap/v1/task/read` | POST | 读任务 task.json + prd.md（读） |
| token | `/tpap/v1/token/rotate` | POST | 轮换 Bearer token（**变更类**） |
| chat | `/tpap/v1/chat/sessions`、`/tpap/v1/chat/session?id=` | GET | 对话会话列表 / 完整转录（只读） |

读操作的实现**复用面板内部同一套 handler**（如 spec/task 读取直接走 GatewayManager
的同一工具执行路径），不另建第二套权限或持久化逻辑——面板内看到的和外部拿到的永远一致。

## 3. 响应信封

```jsonc
// 成功
{ "ok": true, "data": ..., "cursor": { "epoch": "…", "seq": 42 } }
// 失败（HTTP 非 2xx 同构）
{ "ok": false, "error": { "code": "E_UNAUTHORIZED", "message": "缺少或无效的 Bearer token" } }
```

错误码与面板 IPC 错误码（`src/shared/ipc-errors.ts`）同一词汇表。

## 4. 事件与游标（重连语义）

每条事件形如：

```jsonc
{ "seq": 43, "epoch": "k3v9…", "ts": 1789000000000, "type": "gateway.tool_called", "payload": { … } }
```

- **seq**：进程内单调递增，永不复用。
- **epoch**：每次面板启动重新生成。客户端游标的 epoch 与当前不一致 ⇒ 一切作废。
- 拉取规则：
  - 无 cursor（首连）→ `{events: [], nextCursor: 最新, reset: true}`：客户端应全量拉一次
    `/session` 建立基线；
  - epoch 不匹配或 seq 落在被丢弃的区间（事件环上限 1000 条）→ 同样 `reset: true`；
  - 正常 → 返回 `(cursor, latest]` 的事件 + 新 cursor。
- **永远不用墙钟时间做续传依据**；ts 仅供展示与排序参考。
- 当前事件源：`snapshot.updated`（任务快照刷新，只带摘要）、`gateway.tool_called`
  （网关调用，含被拦截的）、`access.mutated`（协议自身的变更）。

## 5. 安全门槛（缺一不可）

1. **仅环回**：`server.listen(port, '127.0.0.1')` 硬编码，代码层不存在改绑 0.0.0.0 的配置项。
2. **Bearer token** 使用 32 个随机字节编码的 64 位十六进制值。所有请求先校验凭据和作用域。缺少凭据、凭据无效或越权时返回 401。
3. **confirm 门槛**：变更类操作（`tools/call`、`token/rotate`）请求体必须显式
   `"confirm": true`，否则 422 `E_DENIED` 且**不产生任何副作用**。这是防"客户端误重试/
   半实现客户端"误触发变更的最后一道闸。
4. **幂等**：变更操作可携带 `requestId`（≤64 字符）；服务端以 LRU(256)+TTL(10min) 缓存
   首次结果，重复 requestId 直接返回 `{idempotentReplay: true}`——响应丢失后的重试不会
   造成二次变更。未携带时服务端生成一次性 id（等于不幂等，语义等同"发即失"）。
5. **默认关闭**：`settings.access.enabled` 默认 `false`，需在设置页显式开启。
6. **请求体上限**：1 MiB，超出直接失败，防止内存滥用。

## 6. token 生命周期

- 从设置页复制长期令牌。它由系统加密后保存到 `<userData>/access-token.protected`。首次读取旧明文时先加密、回读并验证，再移除原件。加密不可用或解密失败时保留已有凭据并拒绝启动服务。
- 监听成功后创建独立的 `<userData>/access-token`，仅用于 `/tpap/v1/apps/` 下的操作和 `/tpap/v1/mcp`。客户端每次从端点描述文件旁重新读取。服务停止时撤销授权并尝试移除文件。异常退出残留的值在重启后失效。
- 重置会轮换长期令牌和当前客户端令牌。旧令牌失效。客户端不得把运行期令牌保存为长期配置。

## 7. 版本化

路径携带 `/tpap/v1/`。破坏性变更将启用 `/tpap/v2/` 并保留 v1 至少一个大版本周期；
`host` 端点返回 `protocol: "tpap/1"` 供客户端协商。

## 8. 快速上手

```bash
# 1. 面板设置页 → 本地接入协议（TPAP）→ 启动接入服务，复制端点与 token
# 2. 读取当前项目快照
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:39580/tpap/v1/session
# 3. 增量订阅事件
curl -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:39580/tpap/v1/events?cursor=<epoch>:<seq>"
# 4. 调用网关工具（变更类：必须 confirm，建议带 requestId 幂等）
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"toolName":"weknora_search","args":{"query":"架构规范"},"confirm":true,"requestId":"req-42"}' \
  http://127.0.0.1:39580/tpap/v1/tools/call
```

## 9. Local application resources

These routes use the same application runtime as the header panel and Run tool page.

| Method | Endpoint | Parameters |
| --- | --- | --- |
| GET | `/tpap/v1/apps/list` | `project=<absolute known project root>` |
| GET | `/tpap/v1/apps/status` | `project`, `appId` |
| GET | `/tpap/v1/apps/logs` | `project`, `appId`, optional nonnegative `after` cursor |
| POST | `/tpap/v1/apps/start` | `project`, `appId`, `confirm: true`, `requestId` |
| POST | `/tpap/v1/apps/stop` | Same mutation fields |
| POST | `/tpap/v1/apps/restart` | Same mutation fields |

All routes authenticate before routing. `project` is explicit and must already be known to the panel; no route opens a new project or accepts a shell command, configuration patch or environment override. Success is `{ok:true,data:<runtime result>}`. Failure uses the normal `error.code/message` envelope and may include `reason`, `root` and `appId`. Unapproved execution returns HTTP 403 / `E_DENIED` with `reason: APPROVAL_REQUIRED`; approval is available only through the human panel path, never through TPAP `confirm`.

App mutations require a 1-64 character `requestId` containing letters, digits, `.`, `_`, `:` or `-`. Identical concurrent requests share an in-flight operation and later retries replay its completed result. Reusing the same ID for a different application/project/action returns HTTP 409 / `E_CONFLICT`. Completed entries use a bounded 256-entry, ten-minute cache; active entries are not evicted to permit duplicate execution. Client disconnection/timeout does not imply cancellation: inspect status or retry with the same ID.

Application lifecycle events use `application.state`, `application.attention` and `application.done` with root/app/run identity, process state, readiness state and approval status only. Event history contains neither console output nor environment values. Read bounded output explicitly through `/apps/logs`, observing its run ID, cursor and truncation flag.

`crux-cli app` 从 `<userData>/access-endpoint.json` 读取当前环回端点。描述文件不含令牌。安装命令不会自动开启服务。命令和运行条件见[本机应用运行](local-app-runtime.md)。
