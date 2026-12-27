# Manual Git Workspace

## 1. Scope / Trigger

Read this when changing manual Git writes, their IPC/preload bridge or branch UI.
`services/git-workspace/` is separate from the bounded read-only Git viewer.
It is not an external Agent/TPAP capability and must never write the current
development repository as part of a smoke test.

## 2. Signatures

`src/shared/git-workspace.ts` owns the strict Zod requests of the service. The window
reaches it through one channel, `conversationProjectWorkbench` (`git.*` actions in
`src/shared/conversation/project-workbench.ts`): with a `threadId` for a conversation's
folder or copy, without one for a repository opened on its own (`ipc/git-folder-scope.ts`
decides which folder that may be). `api.gitWorkspace.status` only reads.

The facade takes canonical root, validated input and optional main-owned
`GitWorkspaceOperationOptions` (`guard`, `review`, `stillCurrent`). A new Git write is a
new `git.*` action there, never a second channel.

## 3. Contracts

- Main captures active root and project generation, compares `expectedRoot`,
  checks the ordinary main-window sender for writes and rechecks inside the
  repository queue and after native review. A -> B -> A is still stale.
- A snapshot includes actual branch/HEAD, unborn/detached state, staged/unstaged
  paths (including rename origin), untracked paths, branches, sanitized remotes,
  operation/conflict state and a 64-hex revision. The revision fences relevant
  HEAD, index, dirty content and configuration, not just the current branch name.
- Paths are literal argv pathspecs. No wildcard, traversal or foreign-root requests.
- A commit from the window names its files and needs no second dialog; only a push to
  a branch others share is confirmed, in place. Snapshot/message are rechecked before
  using a private copy of the reviewed index; native pre-commit,
  prepare-commit-msg and commit-msg hooks run there. A changed tree or message
  fails closed. Commit publication uses old-HEAD compare-and-swap; signing follows
  `commit.gpgsign`. Post-commit failure reports an already-created commit honestly.
- Push reviews one configured remote URL and an explicit current HEAD object to
  destination-branch refspec. No implicit tags/mirror/submodule/force push. No
  background fetch/pull. Credentials are not displayed. Authentication helpers
  remain Git-owned; terminal prompting is disabled and execution is bounded.
  Redact URL userinfo for all URI transports, not only HTTP(S), before projecting
  configured remotes or native review text.
- Repositories with active external clean/process filters (including LFS) are
  rejected before state reads can execute those filters. Gitlink staging and
  branch switching with submodules are explicitly unsupported, not auto-managed.
- Commands use `spawn` argv (no shell), strip inherited Git root/index/config
  redirections, disable optional read-side effects and lazy fetch, bound stdout
  (4 MiB), stderr (32 KiB) and time (30s local, 60s push). Limits also bound dirty
  content/index reads; over-limit state fails instead of being called clean.
- Timeout/overflow stops only the invocation-owned tree within a bounded cleanup
  budget. Unverified cleanup retains transaction files/index lock and reports
  `uncertain`; never delete a foreign/stale lock or claim remote rollback.
- Failures may include `mutationCompleted`, `committed` and `uncertain`. UI must
  show those outcomes and refresh deliberately rather than blindly repeat writes.
  Access logs contain summaries, not commit messages, credentials or raw output.

## 4. Validation & Error Matrix

| Condition | Result |
| --- | --- |
| No project / foreign root / wrong sender | No write; structured unavailable/denied error |
| Strict DTO, empty path/message, invalid branch/remote | `E_INVALID_ARG` before mutation |
| Stale revision, concurrent index/HEAD change, conflict/operation | `E_CONFLICT`; refresh and review again |
| Dirty or occupied branch switch | Explicit rejection; no stash, force or discard |
| Existing index lock | Fail without removing or replacing its owner |
| Missing Git / non-repository | Honest unavailable/not-found state |
| Cancelled native commit/push | `E_DENIED`; zero commit/push |
| Hook changes private tree/message | Conflict; no reviewed commit publication |
| Post-commit hook / post-push upstream failure | Failure with `mutationCompleted`; do not duplicate work |
| Post-checkout hook fails after HEAD changed | Observe actual branch and report `mutationCompleted`; never imply rollback |
| Push rejection / auth / timeout | Actionable failure, never retry as force; timeout is uncertain |

## 5. Good / Base / Bad Cases

Good: stage one Unicode path, review exactly its staged tree, commit while other
working files remain untouched, then push explicitly to a local fixture remote.
Bad: reuse a stale branch label as authority, run `git add .` for a selection,
include concurrently staged content or automatically remove an index lock.

## 6. Validation

Run `npm run typecheck`, `npm run build` and `npm run check:ui`. Scripted Git validation must use disposable normal/unborn/linked-worktree repositories and a local bare remote in OS TEMP, never the development repository.

Verify actual bytes, index and refs after selected-path operations, rename/delete/Unicode paths, stale content/index/HEAD, hook races, queued commands, cancellation and rejected push. Exercise current sender/root/generation fences through real IPC and visible error/retry states. The running application must survive panel collapse and unrelated Git operations; check both themes and constrained dock layouts.

## 7. Wrong vs Correct

Wrong: renderer calls an arbitrary shell command/root with `confirm: true` and
immediately shows success; `git commit -a` includes unreviewed work.

Correct: strict stored domain requests, captured main root/generation and native
review, verified private index plus CAS, then actual result/error projection.
