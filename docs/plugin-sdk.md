# crux 通知插件 SDK

API v1 支持 `notification.format`。在工作项的群通知中，插件能读取标题和正文，返回供用户确认的文本。任务描述可能包含私人内容。只为信任的插件和项目开启授权，发送前检查收件群、正文和链接。

## 开发与打包

使用项目开发环境的 Node 24、已安装的仓库依赖和 [WABT](https://github.com/WebAssembly/wabt) 的 `wat2wasm` 命令。从仓库根运行以下 PowerShell 命令。`init` 创建新目录，`pack` 拒绝覆盖已有的 `plugin.crux`。

```powershell
$pluginDir = Join-Path $env:TEMP ('crux-notify-' + [guid]::NewGuid())
npm run plugin -- init "$pluginDir" team.notify
wat2wasm "$pluginDir\plugin.wat" -o "$pluginDir\plugin.wasm"
npm run plugin -- pack "$pluginDir"
npm run plugin -- check "$pluginDir\plugin.crux"
```

模板在标题有足够空间时添加 `[crux] `。`pack` 和 `check` 在独立进程使用内置示例文本调用插件，并输出 ID、版本、权限和 SHA-256。每次修改后使用新输出目录保存发布包。其他编译器生成的 WebAssembly 也可写入 `plugin.wasm`。

`npm run --silent plugin -- schema` 输出由运行时清单校验器生成的 JSON Schema。

```json
{
  "apiVersion": 1,
  "id": "team.notify",
  "version": "1.0.0",
  "entry": "plugin.wasm",
  "capabilities": ["notification.format"]
}
```

`id` 以小写字母开头，限 64 个小写字母、数字、点、下划线或短横线。`version` 使用三段非负整数。清单上限 2 KiB，模块上限 256 KiB，包上限 352 KiB。包包含 `manifest` 和标准 Base64 编码的 `module`。未知字段、版本、权限、入口和不规范编码会被拒绝。

## 授权与关闭

先启动一次目标环境以创建用户配置。`$project` 指向要授权的工程根，`$digest` 为从可信发布方另行核对的 64 位小写十六进制摘要。自行开发时可使用自己打包得到的摘要。摘要校验只确认内容一致，不能证明发布者身份。

```powershell
npm run plugin -- enable "$pluginDir\plugin.crux" "$digest" "$project"
npm run plugin -- disable "$project"
```

默认操作当前开发副本。在命令末尾加 `--production` 操作当前用户的正式环境。授权保存在用户配置目录，每个环境的每个物理项目只能启用一个通知插件。再次启用会替换原授权。关闭后原包内容由停用标记替换。项目内文件、连接配置和渲染进程不能开启插件。

更改在下次预览或发送时生效。已授权时，预览与发送各运行一次插件。发送前再次核对项目、任务内容、绑定和连接修订、授权文件身份与格式化结果。任何一项变化均需重新预览。授权记录损坏、插件异常或超时时停止发送。已经交给群机器人的请求无法撤回，结果不明时先到目标群核实。

## WebAssembly 接口

只导入 `crux.memory`，使用一页固定的 65,536 字节内存。只导出 `format(i32, i32) -> (i32, i32)`。两个参数与两个返回值依次表示标题、正文的 UTF-8 字节数。输出覆盖原位置，无需结尾空字符。

| 区域 | 起始字节 | 容量 | 返回限制 |
| --- | ---: | ---: | --- |
| 标题 | 0 | 1,024 | 最多 200 个 UTF-16 代码单元，禁止换行 |
| 正文 | 1,024 | 8,192 | 最多 2,000 个 UTF-16 代码单元 |
| 工作区 | 9,216 | 56,320 | 进程退出时释放 |

禁止 WASI、其他导入、内置内存、表及启动函数。输出必须是有效的 UTF-8，禁止空字符和双向排版控制符，标题与正文不能同时为空白。两个请求使用各自的新进程，插件不能依赖上一轮内存。

每个后台同时最多运行两次格式化。进程启动至退出限时 3 秒，超时或取消时终止子进程。V8 老生代上限 48 MiB，WebAssembly 已提交代码上限 16 MiB。这些约束不保证进程总内存上限。正式环境只使用随包校验的 Node。开发环境使用当前运行时。执行边界由固定宿主脚本、WebAssembly 导入限制和进程回收共同提供。插件无文件、网络、进程、凭据或回执接口。

## 诊断

`npm run --silent doctor -- --json` 读取最近的后台采样。正式环境在末尾加 `--production`。通过 `startedAt` 和 `sampledAt` 判断数据时效，`active` 是采样瞬间的在途调用数。后台合并一秒内的变化，正常关机时刷新。

| 字段 | 含义 |
| --- | --- |
| `activations`、`activationMs` | 内置能力的激活尝试次数和最近一次加载耗时。外部插件记录成功返回次数与最近成功子进程从启动至调用前的毫秒数 |
| `calls`、`rejected`、`lastRejection`、`maxActive`、`lastMs` | 已准入调用数、准入前被拒绝次数及最近拒绝原因、并发峰值和最近调用毫秒数。外部调用耗时包含启动、执行和回收 |
| `peakRssBytes` | 成功返回的独立插件子进程所报告的最高常驻内存字节数，包含运行时开销。共享进程内的能力不提供此字段 |
| `failures`、`lastFailure`、`failedAt`、`lastExit` | 执行或生命周期故障次数、最近故障码和时间、最近外部调用结果。业务返回的拒绝和接口抛出的异常分开处理 |
| `failedMethod`、`failureCode` | 内置能力最近异常对应的已登记方法名及已识别的后台错误码。未识别的值省略，不保存异常原文 |

`busy` 时等待其他调用结束。`invalid` 或 `denied` 时检查清单、入口、导入与授权。`output` 时检查偏移、长度和编码。`trap`、`timeout` 或 `crash` 时先停用插件，在开发环境检查模块和运行时。`cancelled` 表示请求被取消或宿主正在关闭。
