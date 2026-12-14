# Crux 移动远程控制指南（iOS / Android / PWA）

Crux 移动操控让你通过手机随时远程查看桌面端正在运行的 Agent 会话、发送指令、审查文件 Diff、批准或拒绝工具权限请求，以及管理项目任务与待办。

---

## 1. 架构概览

Crux 采用**本地优先（Local-First）与宿主即服务器（BYOS）**架构：

- **桌面守护进程（Daemon）直连托管**：`mobile-gateway` 作为 Crux Daemon 的按需延迟加载能力运行（**默认关闭**，开启后随 Daemon 驻留，桌面窗口关闭且开启“后台保活”时依然可用）。
- **数据与执行不离机**：本地代码仓库、模型密钥、Git 状态与 Agent/ACP 执行全程留在你的桌面电脑上；手机端只通过受鉴权的 REST（`/api/mobile/v1/*`）与 WebSocket（`/ws/mobile/v1`）接收事件流并下发幂等控制指令。
- **单源前端，双形态交付**：`packages/mobile-app` 构建出的静态 SPA 同时支持两种使用方式：
  1. **零安装即用 Web / PWA**：Daemon 在 `/mobile` 路径直接提供前端页面，手机系统相机扫码即可在浏览器打开（可添加到主屏幕全屏使用）。
  2. **Capacitor 9 原生壳（iOS & Android）**：应用 ID 为 `dev.crux.mobile`，提供原生触觉反馈、状态栏主题色同步、键盘与安全区适配、应用前后台与网络切换自动重连、原生相机扫码以及 `crux-mobile://pair` 深链接唤起。

构建与打包产物路径：
- 本地开发 / 独立构建：`npm run mobile:build` 输出至 `packages/mobile-app/dist/` 并镜像到 `out/mobile-app/`。
- 桌面生产构建与安装包：`npm run build` / `npm run dist` 自动构建移动端 SPA 并通过 `electron-builder` 的 `extraResources` 打包到 `<resources>/mobile-app/`（位于 `app.asar` 之外，纯 Node Daemon 可直接读取）。

---

## 2. 三段式安全模型

为防止局域网监听、配对码泄露或设备丢失带来的越权访问，网关强制执行三段式鉴权：

1. **一次性短效配对码（5 分钟有效）**
   - 桌面端生成高熵配对码与 6 位核验短码。
   - 二维码与配对链接将 `code`、主机指纹 `fp` 与候选地址 `urls` **严格放在 URL 的 `#pair?...` Hash 片段中**，不会随 HTTP 请求头或 `Referer` 泄露到访问日志。
   - 前端读取后立即通过 `history.replaceState` 擦除地址栏中的 `#pair?...` 片段。
   - `/api/mobile/v1/pair/exchange` 按来源 IP 限流（5 次/分钟），连续校验失败即立即作废当前配对码。
   - 可在桌面端开启**「新设备接入需本机确认」**，手机提交配对后需在桌面端核对设备名、来源 IP 与 6 位短码并手动批准。
2. **持久化设备令牌（Scoped Device Token）**
   - 配对成功后颁发的设备令牌仅以 **SHA-256 哈希** 形式经系统级加密（Windows DPAPI）保存在桌面端，不落明文。
   - 可在桌面「设置 → 移动操控 → 已配对设备」随时逐台吊销或一键全部吊销；吊销后网关立即向对应设备推送 `host.revoked` 并关闭 WebSocket 连接。
3. **30 秒一次性 WebSocket 票据（WS Ticket）**
   - 建立 `/ws/mobile/v1` 实时连接前，客户端先凭设备令牌向 `POST /api/mobile/v1/ws-ticket` 换取 30 秒单次有效票据，确保长效设备令牌永不进入 WebSocket URL 与反向代理日志。

额外防护机制：
- **来源校验**：API 与 WebSocket 严格校验 `Origin`，仅放行同源、`capacitor://localhost`、`http://localhost`、`https://localhost` 以及携带有效 Bearer 令牌的无 Origin 原生请求，拦截跨站网页攻击。
- **安全响应头**：所有 `/api/mobile/v1/*` 响应附带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`X-Frame-Options: DENY`；SPA 页面启用严格 CSP。
- **幂等与防误触**：发送消息、中止运行与审批操作均携带 UUID `commandId` 去重；高危命令在移动端需长按确认，避免弱网连点或误触。

---

## 3. 网络连通方案（LAN / Tailscale / 自定义隧道）

在 Crux 桌面端打开 **设置 → 移动操控**：

| 场景 | 推荐绑定模式 | 访问方式 | 适用说明 |
| --- | --- | --- | --- |
| **同 Wi-Fi 局域网（最简）** | `lan`（局域网与私网） | `http://<本机局域网IP>:39610/mobile` | 零配置即扫即用；需允许 Windows 防火墙放行 TCP `39610` 端口 |
| **异地安全互联（推荐）** | `lan` 或 `loopback`（配合 Serve） | `https://<主机名>.ts.net/mobile` | 使用 `tailscale serve --bg 39610` 自动获得可信 HTTPS/WSS 证书，iOS/Android 均无明文限制 |
| **自建反向代理 / 隧道** | `loopback`（仅 `127.0.0.1`） | `https://<你的域名>/mobile` | 搭配 Cloudflare Tunnel / FRP / Caddy 暴露 HTTPS，并将域名填入「自定义远程地址」 |

### Tailscale 快速配置示例

在桌面主机运行（确保已安装并登录 Tailscale，且已在控制台开启 HTTPS Certificates）：

```bash
tailscale serve --bg 39610
```

确认输出 `https://<your-machine>.ts.net` 后：
- 若网关已检测到 Tailscale 地址，可直接勾选或复制使用；
- 如需让配对二维码优先使用 HTTPS 地址，可将 `https://<your-machine>.ts.net` 填入桌面「设置 → 移动操控 → 自定义远程地址」并保存。

### 自定义反向代理要求

若通过 Nginx / Caddy / Cloudflare Tunnel 反向代理到 `http://127.0.0.1:39610`，请确保：
- 放行 `/mobile`、`/api/mobile/v1/*` 与 `/ws/mobile/v1`；
- 对 `/ws/mobile/v1` 正确转发 `Upgrade` 与 `Connection: upgrade` 请求头，并适当延长空闲读超时（客户端每 15 秒发送应用层心跳 `ping`）。

---

## 4. 快速开始：零安装扫码配对（浏览器 / PWA）

1. 在 Crux 桌面端进入 **设置 → 移动操控**，打开 **开启移动操控** 开关。
2. 确认运行状态显示为绿色「运行中」，并检查端口（默认 `39610`）与发现的访问地址。
3. 使用 iPhone 或 Android 手机系统相机扫描界面上的配对二维码（或在手机浏览器粘贴复制的配对链接）。
4. 若桌面端开启了「新设备接入需本机确认」，请核对手机与桌面显示的 6 位短码一致后点击 **批准接入**。
5. 配对完成后即可查看会话、审批工具调用、审查文件 Diff 与管理任务。
6. **添加到主屏幕（推荐）**：
   - **iOS Safari**：点击底部「分享」→「添加到主屏幕」。
   - **Android Chrome**：点击右上角菜单 →「添加到主屏幕」或「安装应用」。

---

## 5. 原生 App 构建指南（Capacitor 9）

所有 Capacitor 原生依赖均隔离在 `packages/mobile-app/` 目录中。

### 5.1 公共准备步骤

在仓库根目录执行：

```bash
# 1. 构建最新移动前端并输出至 packages/mobile-app/dist 与 out/mobile-app
npm run mobile:build

# 2. 安装移动端独立 Capacitor 依赖（仅需首次或依赖变更后执行）
cd packages/mobile-app
npm install --no-audit --no-fund
```

若更新了 `resources/brand/` 品牌图标，可执行以下命令同步生成 iOS AppIcon、Android Adaptive Vector/Mipmap 图标与启动屏：

```bash
npm run brand:sync
```

### 5.2 iOS 构建与 TestFlight 发布（macOS + Xcode）

前置环境：macOS、Xcode 16+、Node.js `>= 24.12.0`。

> Capacitor 9 的 iOS 工程默认采用 Swift Package Manager（`ios/App/CapApp-SPM`），不再依赖 CocoaPods。

```bash
# 在 packages/mobile-app 目录执行
npm run cap:sync:ios
npm run cap:ios
```

在 Xcode 中：
1. 选择 `App` Target → **Signing & Capabilities**，选择你的 Apple Developer Team，确认 Bundle Identifier 为 `dev.crux.mobile`（或组织自有标识）。
2. 连接 iPhone 真机（或模拟器）点击 **Run** 即可调试；首次连接局域网主机时请在系统弹窗中点击 **允许** 本地网络访问。
3. **发布 TestFlight**：
   - 顶部设备选择 **Any iOS Device (arm64)**；
   - 菜单栏执行 **Product → Archive**；
   - 归档完成后点击 **Distribute App → TestFlight & App Store** 上传。

已预置的 `ios/App/App/Info.plist` 关键项：
- `NSCameraUsageDescription`：扫码配对相机权限说明。
- `NSLocalNetworkUsageDescription`：局域网发现与连接桌面守护进程权限说明。
- `NSAppTransportSecurity.NSAllowsLocalNetworking = true`：仅允许局域网/本地网络 HTTP/WS，公网域名维持强制 HTTPS/WSS。
- `CFBundleURLTypes`：注册 `crux-mobile` 自定义协议以响应 `crux-mobile://pair?...` 深链接。
- `UIViewControllerBasedStatusBarAppearance = true` 与 `ITSAppUsesNonExemptEncryption = false`。

### 5.3 Android 构建与 APK / AAB 打包（Windows / macOS / Linux）

前置环境：JDK 21、Android SDK（配置 `ANDROID_HOME` 与 SDK Platforms / Build-Tools）、Node.js `>= 24.12.0`。

#### 方式一：命令行构建 Debug APK

```bash
# 在 packages/mobile-app 目录执行
npm run cap:sync:android
npm run cap:build:android
```

构建产物位于：
`packages/mobile-app/android/app/build/outputs/apk/debug/app-debug.apk`

可通过 `adb install` 安装到真机，或直接传到手机安装测试。

#### 方式二：Android Studio 调试与签名发布（Release APK / AAB）

```bash
# 在 packages/mobile-app 目录执行
npm run cap:sync:android
npm run cap:android
```

在 Android Studio 中等待 Gradle 同步完成后：
- 真机调试：点击 **Run**；
- 正式发布：菜单栏 **Build → Generate Signed App Bundle / APK**，选择密钥库并导出 `.aab` 或 `.apk`。

#### Android WebView 明文与混合内容架构说明

- `capacitor.config.ts` 显式配置了 `server.androidScheme: 'http'`（WebView 原点为 `http://localhost`），而非 `https://localhost`。
- **原因**：在 Android WebView 中，若页面原点为 `https://localhost`，访问用户局域网内的 `http://192.168.x.x:39610` 或 `ws://` 会被 Chromium 内核作为 **Mixed Content** 直接拦截；而 `http://localhost` 根据 W3C 规范仍属于安全上下文（`crypto.randomUUID` 等 API 正常可用），同时可正常访问局域网 `http/ws` 与远程 `https/wss` 端点。
- 配合 `android/app/src/main/res/xml/network_security_config.xml`：由于 Android XML 配置不支持 RFC1918 / `100.64.0.0/10` CIDR 网段通配，配置文件允许动态局域网/Tailnet IP 通信，同时在正式版严格仅信任系统根证书（不信任用户自定义 CA）。在公共或非可信 Wi-Fi 下，务必通过 HTTPS/WSS（如 `tailscale serve` 或 Cloudflare Tunnel）连接。

已预置的 `AndroidManifest.xml` 关键项：
- 权限：`INTERNET`、`ACCESS_NETWORK_STATE`、`CAMERA`（相机硬件标记为 `android:required="false"`，兼容无摄像头平板设备）。
- 深链接：`crux-mobile://pair` `<intent-filter>`，配合 `singleTask` 启动模式与 `windowSoftInputMode="adjustResize"`。

### 5.4 扫码能力说明

`packages/mobile-app` 已预装官方 `@capacitor/barcode-scanner` 插件，前端按以下优先级自动降级：
1. 原生 App 内优先调用 Capacitor 原生相机扫码；
2. 移动浏览器支持 `BarcodeDetector` 时启用摄像头扫码预览；
3. 任何环境下均支持直接粘贴 `#pair?...` 配对链接或手动输入主机地址 + 6 位短码完成配对。

---

## 6. 故障排查

- **手机扫局域网二维码打不开页面**
  - 检查桌面「设置 → 移动操控」是否已开启，且绑定模式不是 `loopback`（仅本机回环）。
  - 检查手机与电脑是否在同一 Wi-Fi 子网，且路由器未开启「AP 隔离 / 访客网络隔离」。
  - 检查 Windows Defender 防火墙是否放行了 Crux / Node 对 TCP 端口 `39610` 的入站连接。
- **iOS 局域网连接超时或被拒绝**
  - 打开 iOS 系统 **设置 → 隐私与安全性 → 本地网络**，确认 **Crux**（或 Safari）开关处于打开状态。
  - 若使用 Tailscale 远程访问，优先运行 `tailscale serve --bg 39610` 获取 `https://*.ts.net` 地址，避免 iOS ATS 拦截非局域网明文 IP。
- **iOS 切后台再切回时消息停住**
  - 正常情况下应用回前台会自动销毁旧连接并按事件游标 `sinceSequence` 增量补发或快照恢复；如网络切换较慢，可下拉列表或点击顶栏重连横幅立即刷新。
- **Windows 执行 `npm run cap:sync` 报错 `EPERM: operation not permitted, symlink ... CapApp-SPM`**
  - 这是 Windows 未开启「开发者模式」时系统禁止非管理员进程创建符号链接所致，不影响 Android 打包。在 Windows 上请使用 `npm run cap:sync:android`；iOS 同步与编译请在 macOS 上执行（或开启 Windows 系统「开发者模式」后重试）。
- **提示配对码过期、错误次数过多或设备已被吊销**
  - 在桌面「设置 → 移动操控」点击 **刷新配对码** 重新生成；若设备已被吊销，需在手机端点击「重新配对 / 解除配对」后重新扫码。
- **修改端口或远程地址后旧链接失效**
  - 保存网关配置后会重新绑定监听端口并刷新候选地址，请点击 **刷新配对码** 使用新二维码配对。
