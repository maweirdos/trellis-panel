# Shared Development Guidelines

Install or update dependencies in the package that imports them. The [desktop app](../../../README.md#快速开始), [team service](../../../packages/team-service/README.md#runtime-and-build) and [team Web client](../../../packages/team-web/README.md#develop-and-build) each use their own npm manifest and lockfile. Keep the root `postinstall` enabled for desktop dependencies.

---

## Documentation Files

| File                                               | Description                       | When to Read           |
| -------------------------------------------------- | --------------------------------- | ---------------------- |
| [code-quality.md](./code-quality.md)               | Code quality mandatory rules      | Always                 |
| [typescript.md](./typescript.md)                   | TypeScript best practices         | Type-related decisions |
| [workflow-contracts.md](./workflow-contracts.md)   | Managed workflow identity, schemas, legacy adapters and plan/graph contracts | Workflow/runtime/team integration |
| [git-conventions.md](./git-conventions.md)         | Git commit and branch conventions | Before committing      |
| [timestamp.md](./timestamp.md)                     | Timestamp format specification    | Date/time handling     |
| [crux-collaboration.md](./crux-collaboration.md) | Local/shared workspaces, accounts, space ACL, task/version invariants, scoped commands and business icons | Team collaboration |
| [creations.md](./creations.md) | Fixed HTML revisions, webpage opinions, task adoption and bounded AI/native materials | Personal/team creation and handoff |
| [design-workspace.md](./design-workspace.md) | Pi design generation, private canvas identity, DOM selection, candidates, export and public playback | Design conversations / canvas / library |
| [Local team collaboration](../../../docs/team-collaboration.md#start-the-service) | Build both team packages and start the local service | Running the desktop with team accounts |

---

## Quick Navigation

| Task                  | File                                       |
| --------------------- | ------------------------------------------ |
| Code quality rules    | [code-quality.md](./code-quality.md)       |
| Type annotations      | [typescript.md](./typescript.md)           |
| Commit message format | [git-conventions.md](./git-conventions.md) |
| Branch naming         | [git-conventions.md](./git-conventions.md) |
| Timestamp handling    | [timestamp.md](./timestamp.md)             |

---

## Core Rules (MANDATORY)

| Rule                                 | File                                       |
| ------------------------------------ | ------------------------------------------ |
| No non-null assertions (`!`)         | [code-quality.md](./code-quality.md)       |
| Use explicit type annotations        | [typescript.md](./typescript.md)           |
| Chinese commit descriptions and bodies; Conventional Commit format | [git-conventions.md](./git-conventions.md) |
| Preserve the unit and encoding declared by the owning storage and wire contract | [Database](../backend/database.md) |

---

## Before Every Commit

- [ ] Relevant `npm run build`, `npm run check:acpx` and `npm run check:ui` checks pass
- [ ] `npm run typecheck` - 0 errors
- [ ] No non-null assertions (`!`)
- [ ] Commit message follows format
- [ ] Commit description and prose body use Chinese
- [ ] Behavior is verified locally under the root [local-only validation rule](../../../AGENTS.md)

---

## Code Review Checklist

- [ ] Types are explicit, not `any`
- [ ] Error handling is proper
- [ ] Naming follows conventions
- [ ] No duplicate code
