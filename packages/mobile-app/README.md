# @crux/mobile-app

Crux 移动远程控制端：同一份 React + Vite 前端同时以 **Daemon 托管 Web/PWA（`/mobile`）** 与 **Capacitor 9 原生壳（iOS & Android）** 两种形态运行。

完整的使用、网络安全与发布说明见 [docs/mobile-remote.md](../../docs/mobile-remote.md)。

## 目录结构

- `src/`：移动前端源码（复用 `packages/workspace-ui` 设计令牌与共享控件，使用 `src/shared/mobile-gateway.ts` 契约）
- `capacitor.config.ts`：Capacitor 原生壳配置（`appId: dev.crux.mobile`，`androidScheme: 'http'`，`iosScheme: 'capacitor'`）
- `ios/`：Xcode 原生工程（Capacitor 9 + Swift Package Manager `CapApp-SPM`）
- `android/`：Android Studio / Gradle 原生工程（`minSdk 26`、`network_security_config.xml`、Adaptive Icon）
- `scripts/sync-brand-assets.mjs`：零外部依赖的品牌资源同步脚本，从 `resources/brand/` 生成 iOS AppIcon、Android 矢量/位图启动图标与暗色启动屏

## 依赖隔离原则

- Web 构建工具（Vite、React、Tailwind CSS、TypeScript）直接复用仓库根目录 `node_modules`，无需在子包重复安装。
- 所有 `@capacitor/*` 原生壳依赖严格隔离在本目录 `package.json` 中，不污染根 `package.json` 或桌面安装包 `app.asar`。

## 常用命令

### 仓库根目录执行（Web 构建与质检）

```bash
# 本地开发服务器（监听 0.0.0.0:5448，自动反代 /api/mobile 与 /ws/mobile 到本机 39610）
npm run mobile:dev

# 构建移动 SPA 并镜像到 out/mobile-app/（供 Crux Daemon 直接托管）
npm run mobile:build

# 移动端 TypeScript 类型检查
npm run mobile:typecheck

# 架构边界与设计系统检查（已纳入 packages/mobile-app/src）
npm run check:architecture
npm run check:ui
```

### 在 `packages/mobile-app/` 目录执行（原生壳打包）

首次打包原生 App 前安装隔离的 Capacitor 依赖：

```bash
cd packages/mobile-app
npm install --no-audit --no-fund
```

随后按目标平台执行：

```bash
# 重新从 resources/brand/ 同步 iOS / Android 图标与启动屏
npm run brand:sync

# 同步前端构建产物与原生插件（macOS 可同步双端；Windows 请使用 cap:sync:android）
npm run cap:sync
npm run cap:sync:android
npm run cap:sync:ios

# 在 Xcode / Android Studio 中打开工程
npm run cap:ios
npm run cap:android

# 直接通过 Gradle 构建 Android Debug APK
npm run cap:build:android

# 检查 Capacitor 环境与插件状态
npm run cap:doctor
```

## 原生配置要点

- **Android 混合内容处理**：`capacitor.config.ts` 显式设置 `server.androidScheme = 'http'`（原点 `http://localhost`，仍属 W3C 安全上下文），配合 `android/app/src/main/res/xml/network_security_config.xml`，避免 Android WebView 在 `https://localhost` 原点下将局域网 `http://192.168.x.x:39610` / `ws://` 请求当作 Mixed Content 拦截。
- **iOS 本地网络与 ATS**：`ios/App/App/Info.plist` 已配置 `NSAppTransportSecurity.NSAllowsLocalNetworking = true`（仅放行局域网明文，公网保持严格 HTTPS/WSS），以及相机与本地网络权限说明。
- **深链接配对**：双端已注册自定义协议 `crux-mobile://pair?...`，与前端 `src/native/bridge.ts` 中的 `appUrlOpen` / `getLaunchUrl` 联动。
- **Windows 同步 iOS 说明**：Capacitor 9 的 `CapApp-SPM` 在更新 iOS 插件时会创建符号链接（`ios/App/CapApp-SPM/symlinks/`）。未开启「开发者模式」的 Windows 机器运行 `npm run cap:sync` 会在 iOS 步骤报 `EPERM: symlink`；Windows 本地开发 Android 请直接运行 `npm run cap:sync:android`，iOS 同步与出包在 macOS（Xcode 或 CI）执行。
