# External Application Connectors

The desktop **应用集成** directory manages Jira, GitHub, GitLab, Gitee, DingTalk, Feishu, and WeKnora connections. Connection secrets stay on this machine. Project bindings select a Jira default query, repository, group-notification destination, or default knowledge collections.

## Project knowledge and WeKnora

Add/test the WeKnora connection in Integrations, then bind its default collections
to the selected project. A saved connection alone does not enable knowledge for
every project. The Knowledge page and existing Agent conversation use the same
project scope; a per-use adjustment is visible and temporary, and resets on
application restart. No binding or an empty selection never means all libraries.

Requirements intake can seed an editable, unsent draft in the existing native
Agent conversation. The user discusses normally, then asks the same Agent to
organize the requirements. Native tools let it actually save a complete document
under `.trellis/notes/`, without copying an answer into a form. Compact real
lookup/source and document results appear in the turn. Attachment, discovery and
actual calls remain separate observed states.

When requested, the Agent can hand the saved version to an existing task with
revision checks, or create a new planning task and its developer PRD. This never
starts implementation or changes Jira state. Saving a conversational document
records its origin and unresolved questions, not formal business approval.

On an explicit conversational publication request, the Agent publishes the exact
saved version to the unique eligible project library, or asks which destination
when ambiguous. Manual management previews are still available but are not
required for this path. A create acknowledgement retains the remote document ID, not a claim of
completed indexing. Lost responses stay uncertain across restart and are not
automatically reposted. Publication history loads older pages explicitly so an
older unresolved result can still be checked and resolved. Local saving does not
publish. Legacy opt-in spec sync stays
in a separate compatibility area; automatic archive deposition remains disabled.

Existing WeKnora settings can be explicitly imported and optionally bound only to
the selected project. Integration storage v1 is backed up before v2 migration.
Private source evidence and publication receipts stay in application data;
project Markdown may be shared with the repository. A full application restart
is required when the loaded main/preload lacks the new knowledge API.

The MCP server uses exact dependency `@modelcontextprotocol/sdk` 1.32.1 (MIT).
Its license notice is retained in `resources/licenses/modelcontextprotocol-sdk.txt`
and the dependency's own license must remain in packaged distributions. Controlled
core/MCP/ReactDOM checks are not proof of deployed WeKnora response compatibility,
real model behavior, corporate proxy/CA or packaged-app acceptance. Separate
synthetic real Codex checks verify discussion synthesis and actual local
document/planning outputs; they do not verify production WeKnora publication.
The host scopes its own tools, not other globally installed native MCP plugins.
Shared instructions require project knowledge lookup through the project bridge;
they are model guidance rather than an external-plugin ACL.

## Supported workflows

- Jira Server 8.1 / REST v2: query paged issues, create/open an associated local task, refresh source results, and explicitly comment or transition linked issues. Existing local task descriptions and historical source identities remain intact.
- Repository providers: read authorized repositories and PRs/MRs; associate remote objects from a work item or the directory. Source links and their association-time snapshots remain available after a connection is disabled.
- DingTalk/Feishu: configure an official group robot URL and optional signing secret; bind it to a project. Select a work item, preview its summary and destination, then explicitly send. Saving or inspecting configuration never sends a message.

Existing Jira/GitLab settings appear as labeled compatibility entries. New connections can be added independently. The old GitLab MR creation workflow remains available through its legacy configuration; the new common repository interface is read-only.

GitLab browser login: add a connection, choose browser authorization, enter the
instance URL and its OAuth Application ID, then save. The connection card's browser
login button opens the system browser; complete GitLab login/consent there. The
application needs to be registered once on that GitLab instance with Confidential
unchecked, scopes `read_api` and `read_user`, and exact redirect URI
`http://127.0.0.1:17654/oauth/callback/gitlab`. Setup instructions and an application
settings link are included in the editor. Authorization can be cancelled and
expires after five minutes; leaving its source page cancels the pending flow.
Tokens are encrypted locally and refresh automatically. Existing PAT connections
stay PAT until explicitly changed; legacy username/password settings remain valid.

Connection configuration, authentication verification, and real business capability are distinct states. Repository reads page at most 30 rows at a time. A failed/uncertain notification is not retried automatically; inspect the target group before creating a new send intent.

## Extension guide

For project-specific message formatting, use the [notification plugin SDK](plugin-sdk.md). A formatter receives only a title and body. The native connector owns destination validation, credentials, delivery and receipts. A changed approval, binding, source or rendered message requires another preview.

The host loads trusted, build-time imports. A connection can be enabled or disabled at runtime. Adding executable code requires a new build.

An ID permanently identifies its service. Removing a connector from a build leaves its protected connections, deletion markers and job records in place. The directory hides unavailable providers. The scheduler skips their queued jobs and keeps uncertain outcomes fenced. Restoring that service under its original ID allows existing connections to be checked again. Never reuse its ID for a different service.

### Add a repository connector

1. Add one entry to `INTEGRATION_CATALOG` in `src/shared/integrations.ts`. Choose a stable lower-case ID matching `^[a-z][a-z0-9._-]{0,63}$`, category `repositories`, capability `repository.read`, and the minimum configuration fields. Mark credentials `secret`. Fixed-host providers declare `instanceUrl`. The ID type, validation schema, default directory entry and connection editor follow this declaration.
2. Implement `RepositoryPort` in `src/main/services/integrations/providers/`. The three methods are `inspect`, `repositories` and `pullRequests`. Use bounded `integrationFetch`, one page per call, and the captured `ResolvedConnection`. Load SDKs inside the adapter.
3. Add a literal loader in `providers/index.ts`. The `gitee` entry shows the complete registration for a repository with no browser authorization.

```ts
gitee: {
  apiVersion: 1,
  activate: async () => ({ repository: (await import('./repositories')).giteePort })
}
```

Use `validate(connection)` for synchronous configuration checks. Keep network access out of this hook. An OAuth declaration requires an `authorization` port. Notification connectors must validate destinations and supply their own signing, payload and result rules. `task.tracker` contributes a `TaskTrackerPort` with the same provider ID. External mutations additionally require `task.comment` or `task.transition`. Knowledge publication requires `knowledge.publish` and `knowledge.read`.

Use the shared form for ordinary connections. Only providers with multiple presentation roles need entries in `src/shared/integration-directory.ts`. A custom workspace view registers in `provider-extensions.ts` under `src/renderer/src/my/pages/integrations/`. A connector without artwork uses the shared plug icon.

### Add background work

Declare each native method and its mutation classification in `src/shared/daemon/method-manifest.ts`, with its request and response schemas in the owning contract. Add a state file resolver shared with the repository and a contribution in `src/main/daemon/provider-contributions.ts`. Use `integration-workspaces.ts` for durable jobs and `im-extensions.ts` for messaging channels. The host binds the method group before dispatch. Register exactly those methods through `ProviderRegistration.add`.

An extension acquires resources inside `activate`. Immediately register each release through `scope.defer` and observe `scope.signal` during asynchronous startup. Registrations unwind in reverse order on failure and shutdown. A failed cleanup blocks reactivation in that host. Keep connection authority, workspace grants, command receipts and cancellation in the native owner. Do not register a second task source or mutate a shared provider object.

Run `npm run check:all` and build in an independent temporary checkout. Verify first access, simultaneous access, failed activation, cleanup, disabled credentials and restart with retained state. Exercise delivery against a controlled endpoint before using a real account. An HTTP success alone cannot confirm remote delivery.

Connection storage and source references are separate. Project ownership uses canonical roots plus binding/connection revisions; external identity includes source instance and stable remote IDs. Keep the Jira legacy namespace algorithm unchanged when adding another source adapter.

## Reused dependencies and licenses

| Package | Pinned version | License | Responsibility |
| --- | --- | --- | --- |
| `@octokit/rest` | 22.0.1 | MIT | GitHub REST resources and paging |
| `@gitbeaker/rest` | 43.8.0 | MIT | GitLab typed REST resources |
| `@gitbeaker/requester-utils` | 43.8.0 | MIT | Public requester/options formatter for app transport injection |
| `oauth4webapi` | 3.8.8 | MIT | OAuth PKCE/state validation, authorization-code exchange and token refresh |

Update `resources/licenses/integration-connectors.txt` alongside SDK upgrades. Retain packages' own license files. The Jira adapter targets Server 8.1 REST v2. Gitee and group bots use bounded HTTP adapters. See [architecture](architecture.md) for process boundaries and design references.
