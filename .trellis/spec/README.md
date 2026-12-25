# Crux Development Guidelines

跨模块改动先按[工程架构](../../docs/architecture.md)定位写入方、宿主入口和依赖方向。涉及已有迁移时，核对[治理任务池](../../docs/architecture-backlog.md)中的兼容边界。

Install the desktop app's dependencies from the repository root with `npm install`. Keep lifecycle scripts enabled so `postinstall` checks ACP and prepares the Pi tools. See the [desktop quick start](../../README.md#快速开始).

The desktop app, `packages/team-service` and `packages/team-web` each have a separate `package-lock.json`. For local team development use Node.js 24.12.0 or newer and run `npm run team:local` from the root. The launcher installs missing dependencies and builds each team package in its own directory. See [local team collaboration](../../docs/team-collaboration.md#start-the-service).

## Structure

### [Frontend](./frontend/index.md)

React + TypeScript frontend development patterns:

- [Directory Structure](./frontend/directory-structure.md)
- [Components](./frontend/components.md)
- [State Management](./frontend/state-management.md)
- [Hooks](./frontend/hooks.md)
- [IPC Communication](./frontend/ipc-electron.md)
- [CSS Design](./frontend/css-design.md)
- [Type Safety](./frontend/type-safety.md)
- [React Pitfalls](./frontend/react-pitfalls.md)
- [Electron Browser API Restrictions](./frontend/electron-browser-api-restrictions.md)

### [Backend](./backend/index.md)

Electron main process, local daemon and Node team service:

- [Directory Structure](./backend/directory-structure.md)
- [API Module](./backend/api-module.md)
- [API Patterns](./backend/api-patterns.md)
- [Database](./backend/database.md)
- [Logging](./backend/logging.md)
- [Error Handling](./backend/error-handling.md)
- [Pagination](./backend/pagination.md)
- [Environment](./backend/environment.md)
- [Type Safety](./backend/type-safety.md)
- [macOS Permissions](./backend/macos-permissions.md)
- [Text Input](./backend/text-input.md)

### [Shared](./shared/index.md)

Cross-cutting concerns:

- [TypeScript Conventions](./shared/typescript.md)
- [Code Quality](./shared/code-quality.md)
- [Git Conventions](./shared/git-conventions.md)
- [Timestamp Handling](./shared/timestamp.md)

### [Guides](./guides/index.md)

Development thinking guides:

- [Pre-Implementation Checklist](./guides/pre-implementation-checklist.md)
- [Cross-Layer Thinking Guide](./guides/cross-layer-thinking-guide.md)
- [Code Reuse Thinking Guide](./guides/code-reuse-thinking-guide.md)
- [Bug Root Cause Thinking Guide](./guides/bug-root-cause-thinking-guide.md)
- [DB Schema Change Guide](./guides/db-schema-change-guide.md)
- [Transaction Consistency Guide](./guides/transaction-consistency-guide.md)
- [Semantic Change Checklist](./guides/semantic-change-checklist.md)

### [Big Questions / Pitfalls](./big-question/index.md)

Packaging and runtime case studies. For the desktop app's worker build and unpack paths, use the [backend directory guide](./backend/directory-structure.md).

- [Native Module Packaging](./big-question/native-module-packaging.md)
- [Native Module Complex Dependencies](./big-question/native-module-complex-deps.md)
- [IPC Handler Registration](./big-question/ipc-handler-registration.md)
- [Network Stack Differences](./big-question/network-stack-differences.md)
- [Transaction Silent Failure](./big-question/transaction-silent-failure.md)
- [React useState Function](./big-question/react-usestate-function.md)
- [CSS Flex Centering](./big-question/css-flex-centering.md)
- [Timestamp Precision](./big-question/timestamp-precision.md)
- [Bluetooth HID Device](./big-question/bluetooth-hid-device.md)
- [Global Keyboard Hooks](./big-question/global-keyboard-hooks.md)

## Tech Stack

- The desktop renderer uses React 18, TypeScript, Zustand and Tailwind CSS. Preload exposes the desktop IPC bridge. Desktop builds use electron-vite and packaging uses electron-builder. See the [desktop package](../../package.json).
- The desktop, daemon and team service access SQLite through `node:sqlite`. The Python observation hook uses the standard library's `sqlite3` to write to an existing project observation database. See [database ownership and transactions](./backend/database.md).
