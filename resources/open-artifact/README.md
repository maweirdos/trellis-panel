# Crux Open Artifact 运行态与本地化扩展口

本目录存放 Crux 面向 Open Artifact 集成的**方案 B（轻量外挂中文层）**资源，同时为未来演进到**方案 C（Fork 自研编译源码）**预留标准契约。

## 目录说明

- `i18n/overlay-runtime.js`：零依赖 DOM 汉化引擎，严格隔离正文编辑区、画布内容、代码块和输入框值，仅映射编辑器 Chrome 按钮、菜单、属性面板与提示语。
- `i18n/zh-CN/common.json`：8 类内置编辑器通用操作词表。
- `i18n/zh-CN/{design,docs,slides,whiteboard}.json`：4 大核心创作画布专属词表与模板规则。

## 方案 B（当前）与方案 C（Fork 自研）扩展口契约

### 1. 构建期运行态来源覆盖（接入自研 Fork）
执行 `scripts/prepare-open-artifact-runtime.mjs` 时支持：
- `CRUX_OPEN_ARTIFACT_SOURCE_DIR=/abs/path/to/fork-cli-package`
  指向团队 Fork 编译后的 Open Artifact 包目录（只需包含 `package.json`、`scripts/open-artifact.mjs`、`vendor/open-artifact.mjs`）。

### 2. 本地化模式协商（自动从方案 B 平滑切换至方案 C）
通过 `CRUX_OPEN_ARTIFACT_LOCALE_MODE` 控制（默认 `auto`）：
- `auto`（默认）：若目标运行态包的 `package.json` 声明了 `"cruxNativeLocales": ["zh-CN"]`（或在根目录提供 `crux-runtime.json` 声明 `"nativeLocales": ["zh-CN"]`），构建脚本自动切换到 `native` 模式并跳过外挂注入；否则自动注入方案 B 中文覆盖层（`mode: "overlay"`）。
- `overlay`：强制启用方案 B 外挂中文层。
- `native` / `off`：关闭外挂注入（完全由运行态自身原生负责或展示上游原版英文）。

### 3. 运行期自定义运行态调试（免重打包联调 Fork）
启动 Crux 时设置 `CRUX_OPEN_ARTIFACT_RUNTIME_DIR=/abs/path/to/fork-runtime`，主进程将直接加载该目录运行守护进程，并自动按 `runtime-manifest.json` 指纹刷新共享缓存。

### 4. 词表资产复用
切换至方案 C 时，`i18n/zh-CN/*.json` 中按 `namespace` 拆分好的 `exact` 与 `patterns` 可直接作为 Fork 前端 i18n 词典的初始中文语料复用。
