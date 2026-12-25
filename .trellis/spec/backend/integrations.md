# External Integration Contracts (TPD-025)

## 1. Scope / Trigger

Read before modifying external provider adapters, credentials, project bindings, source identities, task references, notifications, or the integration directory. The built-ins are Jira, GitHub, GitLab, Gitee, DingTalk, Feishu, and WeKnora. Connectors are trusted modules shipped with the app; runtime connection enablement is not an executable-plugin sandbox or hot installer. See [knowledge access](./knowledge-access.md) and [Feishu workspace integration](./feishu-workspace.md) for their respective contracts.

## 2. Signatures

- Shared boundary: `src/shared/integrations.ts`, `IntegrationApi`, `BindingRequest`, `ConnectionRequest`, and Zod request/connection/binding/receipt/reference schemas.
- IPC: `ipcInvoke.integration.*` centrally registers explicit `integration:action` channels. Preload exposes `api.integrations`; failures use `ipcFail` with machine-readable codes.
- `new IntegrationRegistry(catalog, connectors)` binds the shared manifests to a typed connector map. `catalog()`, `manifest(id)`, `supports(id, capability)` and `validate(connection)` are synchronous. `activate(id)` returns the checked ports asynchronously.
- `activateConnection(input)` and `activateBinding(input, capability)` recheck the selected connection or binding after module loading. `knowledgePort(connection, 'knowledge.publish')` requires explicit publication support before creating a pending receipt.
- Configuration: `saveConnection(input)`, `saveBinding(input)`, `resolveConnection(input)`, `resolveBinding(input)` in `services/integrations/service.ts`.
- Source: `jiraContext({expectedRoot})`, `jiraSearch({...BindingRequest,jql,requestId})`, `jiraTransitions`, `jiraTransition`, `jiraComment`. Local import extends existing `createTaskFromJira` with optional `integration: BindingRequest`.
- Local associations: `links({expectedRoot,taskDir})`, `attach({...BindingRequest,taskDir,object})`, `unlink({expectedRoot,taskDir,linkId})`.
- Manual notifications: `previewNotification({...BindingRequest,taskDir})`, `sendNotification({...BindingRequest,taskDir,requestId,preview})`. Preserve `formatRevision` in the confirmed preview when present.
- Configuration events: `ipcEvent.integrationsChanged` / `api.integrations.onChanged(callback)`; payload is empty, with no secrets. Refetch owner-scoped local data on changes.
- Jira read cancellation: `cancelRead(requestId)`; requests are keyed by sender ID plus UUID, with at most four active Jira reads per sender.
- Jira native credentials: `jiraAuthorizationHeader(connection, signal?)`, `authorizeJira(connection, signal, relay)` and `inspectJiraConnection(connection)` in `providers/jira-authorization.ts`; consumers use `jiraOptions` for a fresh header per HTTP request.
- Jira HTTPS relay: authenticated device `POST /api/integrations/jira/oauth/relay`; per-attempt capability `POST /api/integrations/jira/oauth/relay/:relayId/poll` and `/cancel`; browser `GET /auth/jira/callback`.

## 3. Contracts

The [plugin SDK](../../../docs/plugin-sdk.md) permits only `notification.format` in API v1. A project grant binds the physical directory, environment and exact package digest. The renderer cannot choose a plugin or a worker. Load the formatter only for preview or send. The child receives title and body only, with no WASI, provider, URL, task identity, repository or credential access.

Recheck the grant before launching the child and after it exits. Re-read the task and binding after asynchronous formatting. Compare the full preview and revision before recording pending delivery. Failure, timeout, cancellation or changed consent prevents a network attempt. Use a controlled transport to verify one delivery per original request ID and no fallback on invalid plugin output.

### Connector registration

`INTEGRATION_CATALOG` supplies `ProviderId`, `providerIdSchema` and the default directory rows. Keep stable IDs and display roles separate. `services/integrations/providers/index.ts` owns the only connector map. Each entry uses `apiVersion: 1`, optional `requires`, synchronous `validate` and `activate(scope)`. Use literal dynamic imports for SDKs and implementation modules. `scope.defer(release)` must immediately follow resource acquisition. Check `scope.signal` during startup.

`repository.read`, `knowledge.read`, `notification.send`, `task.search` and `task.tracker` map to `repository`, `knowledge`, `notification`, `tasks` and `tracker`. The tracker ID must equal the connector ID. Tracker mutations require `task.transition` or `task.comment`. Check the operation's declared capability even if the adapter implements a broader interface. The native owner supplies only the selected connection after grant, revision and instance checks.

`ownConnectors` binds the process registry. `shutdownConnectors()` releases it after domain cleanup. Background jobs and listeners belong to the daemon instance and must never be attached to process-wide connector objects. See [daemon contracts](integration-daemon.md) for method ownership.

`retainedProviderIdSchema` accepts stable IDs matching `extensionIdPattern` in protected connections, including deletion markers. `retainedIntegrationSourceSchema` preserves the original ID in a job. `providerIdSchema` and `integrationSourceSchema` restrict live connections and job admission to the current catalog. Preserve missing providers in the stored state when updating unrelated settings. Never project their configuration, binding or secret fields into the active snapshot. Repeat the installed-source check before dispatch or reconciliation.

### Daemon authority cutover

After `prepareGuiNativeState` completes, the protected daemon settings owner is the only runtime/integration writer. The legacy file/repository rules below describe compatibility migration inputs; they do not permit GUI writes behind a prepared/daemon checkpoint. Read [integration-daemon.md](./integration-daemon.md) for the concrete native ownership protocol and its unexecuted acceptance gates.

The retained `IntegrationApi` forwards explicit operations through `integration.execute`: a bounded RuntimeWire body containing a native-generated cancellation owner UUID, an allowlisted operation and its schema-validated input. `createLegacyIntegrationActions(scope)` runs the existing services inside the actual authenticated workspace scope and validates feature responses. The GUI facade verifies main-window/main-frame identity and captures native project generation before allowing grant/effect submission. Secret patches and OAuth refresh publication remain in the same protected daemon repository.

The Jira/GitLab/DingTalk workspace APIs are separately typed optional preload capabilities. Provider pages must feature-detect them and show unavailable/setup states honestly. Distinct GitLab presentation entries share the existing GitLab provider identity and protected connections. Catalog capability declarations do not prove credentials, permissions or receiver reachability.

Provider mutation receipts live in the daemon's bounded `provider-commands` store; `native.provider.command({commandId})` inspects the original root/profile-scoped receipt. A changed epoch produces unknown rather than replaying an external effect. Common integration reads do not create effect receipts; common mutations preserve their original command UUID.

### Credentials and persistence

`userData/integrations.json` has schema version 2 (validated v1 migration with `.v1.bak`), at most 100 connection records, 500 bindings, 100 notification delivery receipts, and a 2 MiB file limit. Version2 adds legacy-import identity and typed knowledge bindings; knowledge publication receipts are separate private project state. Mutations use atomic replacement; corrupt/future-version data is preserved and rejected, never silently initialized over. New secrets use main-process `safeStorage`; public connections include only non-secret `config` and `hasSecrets` indicators. Full webhook URLs are secrets. Secret patches are `keep`, `replace(value)`, or explicit `clear`.

Legacy Jira/GitLab entries read from their existing settings as a single compatibility source. Strict integration saves use `setSettings(patch, true)` with atomic persistence and cache rollback on failure; old callers retain the best-effort default. A legacy name is fixed. New account connections are independent records. Configuration revision changes invalidate verification and stale caller revisions.

### Browser authorization

Provider manifests declare `authentication` methods and method-specific fields;
`connectionFields` is shared by form rendering and main validation. Missing
`authMethod` retains Basic for legacy Jira records and PAT for other providers.
New Jira and GitLab forms default to PAT;
OAuth is an explicit optional choice and requires the real native authorization
capability plus the provider's registered client configuration. The renderer
interaction contract is [integration-interactions.md](../frontend/integration-interactions.md).
Registry entries declaring OAuth must supply an `AuthorizationPort`.
Snapshots expose `authorizationProviders` from registered native ports. Both this
native capability and the preload methods are required before saving OAuth config
or starting login; a newly compiled shared manifest alone does not prove that the
loaded main process implements authorization.

`integration:authorize` accepts a connection revision and request UUID. Cancellation
is sender+UUID scoped, sender destruction aborts the flow, one authorization may run
at a time, and the complete flow expires in five minutes. New OAuth methods have a
feature-specific preload guard; adding them must not disable unrelated existing
integration features when the loaded main/preload is old.

GitLab uses oauth4webapi 3.8.8 via dynamic ESM import for state, PKCE S256, code
exchange and refresh. Open the system browser; listen only on
`127.0.0.1:17654/oauth/callback/gitlab`. Validate method, exact Host/path and one-time
state before consuming a callback. Reject unrelated/duplicate callbacks, apply
no-store/referrer/CSP headers, and close the listener on success, cancellation,
timeout or error. The server body never echoes callback parameters. Request only
`read_api read_user`, with a registered non-confidential client and no Client Secret.
The explicitly configured company HTTP intranet instance retains HTTP support;
transport must not follow credential-bearing redirects or disable TLS validation.

Store the access/refresh/expiry/issuer/client tuple as one protected `oauthTokens`
secret. Only redacted connection metadata crosses IPC. Save after checking the
captured connection revision/enabled state, then advance revision. Changing auth
method clears previous credentials; changing issuer/client invalidates OAuth tokens.
Refreshes share one promise per connection revision, replace the encrypted token
bundle atomically, and compare the previous encrypted bundle so a late refresh
cannot overwrite a newer login. Internal refresh does not advance configuration
revision. Refresh failure requires a visible login/retry action. PAT and legacy
password-grant credentials keep their existing transport-header semantics.

### Jira PAT and OAuth lifecycle

Jira accepts `basic`, `token` and `oauth2` for HTTP(S) instances, including explicit ports and context paths. PAT uses secret `token` with a Bearer header and requires no username. OAuth config contains `baseUrl`, `clientId` and a product-managed `redirectUri`; secret `clientSecret` is required. New connections default to `http://127.0.0.1:17654/auth/jira/callback`. Preserve a valid stored HTTPS team callback when an edit omits the field; switching to the local callback is explicit and invalidates the old grant. Keep the redirect in native normalization after removing it from editable manifest fields. The native owner opens `/rest/oauth2/latest/authorize` with one-use state, PKCE S256 and `READ WRITE`; exchange and refresh use `/rest/oauth2/latest/token`. Token parameters and client authentication use an `application/x-www-form-urlencoded` POST body; credential-bearing redirects remain forbidden.

Only the exact product local callback uses the loopback listener and bypasses team pairing. Bind `127.0.0.1` before opening the browser, validate GET/Host/path and unique matching state plus a single code or error result, and consume a valid callback at most once. Invalid-source requests must not consume a valid wait. Exchange immediately on callback, without waiting for browser-open confirmation. Cancel, timeout and open failure close the listener and its connections; retain the existing global authorization single-flight and five-minute bound. The browser callback page acknowledges receipt only; account validation and native credential publication determine success.

Jira has separate administrator properties for HTTP instances and HTTP redirects: `atlassian.oauth2.provider.skip.base.url.https.requirement` and `atlassian.oauth2.provider.skip.redirect.url.https.requirement`. Explain only the properties required by the effective URLs. A generic 401/403 or network failure cannot establish their values. Do not disable TLS validation or change Jira configuration automatically.

Only an existing HTTPS team callback creates the relay with `{connectionId,revision,baseUrl,clientId,redirectUri}` through the paired team device. The response is `{relayId,state,claimSecret,redirectUri,expiresAt}` and stays inside native transport. The relay accepts HTTP(S) Jira bases while retaining exact HTTPS public/callback origins. It binds the original person, active device, project permission, service instance/epoch and authorization metadata, and rechecks authority on callback and claim. Poll returns `pending` immediately; `complete` or `denied` is delivered at most once, after which the claim returns `410 JIRA_OAUTH_RELAY_GONE`. A lost claim response requires a new authorization attempt. Attempts expire within five minutes; a returned authorization code is retained for at most ten seconds and must be exchanged immediately. All relay state stays in the service worker's memory and is removed on claim, cancel, expiry or close.

The HTTPS callback relay stores only the short-lived authorization code/error and original owner binding; client secrets, PKCE verifiers and access/refresh tokens never enter the team service. Renderer input may supply a client secret to native storage, but stored secrets and tokens are never returned to renderer. Production requires the configured `TEAM_PUBLIC_ORIGIN` HTTPS origin, a reachable ingress that preserves the exact Host, and routing to the same service instance. Disable callback query logging and redact Authorization at the ingress as well as the application. A configured URL alone does not establish reachability.

Before any PAT/Basic business access, resolve `/rest/api/2/myself`, require an active account and pin `jiraAccount.id`. OAuth pins the authenticated account before saving the grant. Keep `jiraSourceUser` separate and stable so changing authentication does not rename existing task source namespaces. A different authenticated account cannot silently take over an existing connection. Preserve configured connection and binding revisions through provider writes and reconciliation.

OAuth refreshes run at the protected daemon credential owner. A single in-flight promise per connection revision serializes consumers. Persist a protected `refreshAttempt` marker before token dispatch, replace the entire bundle with a compare-and-swap against the marked ciphertext, and keep configuration revision unchanged. A lost response, malformed response or failed save leaves an unknown refresh outcome and requires browser authorization; never automatically reuse that refresh token. Disabling, deleting or editing the connection fences both authorization publication and refresh publication. Authentication never retries an already-dispatched Jira mutation; existing effect receipts determine recovery.

### Identity and scope

Provider ID, configured connection ID, remote instance namespace, project binding ID, and stable taskRef are separate. Main compares `expectedRoot` against the current canonical root before project actions. An accepted operation captures its root and connection revision instead of resolving a different project after an await.

Jira Server/Data Center uses the existing REST v2 adapter. Keep `jiraInstanceIdFor` stable across authentication changes. Resolve numeric issue IDs within their source namespace before relying on display keys, including after a key changes. Key-only historical references do not identify an instance: match explicit instance metadata first, then an unambiguous source URL; otherwise return ambiguity. Different-source identical-key imports gain a source-derived slug suffix to avoid directory collisions. Never overwrite edited local PRDs during source refresh.

A project with no explicit Jira bindings can use the visibly labeled global legacy path. Once Jira bindings exist, disabling/deleting them stops that project source; do not silently fall back to the global connection. Legacy callers without integration context retain their existing API path.

Repository references use `(instanceId, repository, kind, remoteId)` and stable task aliases in existing `source_links`, with `sourceKind='integration.pull_request'`. List/upsert/unlink are workspace/task scoped. A task's association list is capped at 100. Disabling/removing a connection preserves source evidence. Links show status as an association-time snapshot; they do not claim live status.

### Transport and delivery

Use the app's same-instance `proxiedFetch`, a 15-second request timeout, a 2 MiB response cap, and no credential-bearing redirects. SDK requests remain behind adapters. Octokit loads through a native dynamic import; Gitbeaker uses a custom requester based on its public options formatter. Read one 30-item repository/PR page per request, not an unbounded SDK collection.

DingTalk and Feishu accept only their documented HTTPS group-bot hosts/paths. Optional signatures follow each vendor's distinct timestamp/HMAC convention. HTTP success and vendor business-code success are separate. Connection inspection sends no message. Notification sends use exact title/body/task/destination preview comparison, UUID receipts persisted before transport, and no automatic retry. Timeouts/invalid responses/uncertain results remain uncertain. A retained UUID cannot be resubmitted blindly; receipt history is bounded and does not promise remote exactly-once semantics. Stored receipts omit message bodies and secret URLs.

## 4. Validation / Error Matrix

| Condition | Result |
| --- | --- |
| Duplicate ID, missing factory or dependency, unsupported API version, dependency cycle, public and secret field sharing a key | Reject registration before activation |
| Missing or undeclared implementation port, mismatched task source or undeclared write | Deny dispatch before transport |
| Activation fails with successful rollback | Only that activation fails. A later explicit request can retry |
| Cleanup fails | Keep the failed ID unavailable and report incomplete shutdown |
| Well-formed stored ID absent from the current build | Start normally, retain the data, omit inactive connections and skip dispatch |
| Invalid stored identity, malformed record or unsupported version | Reject the state and preserve the original data |
| Invalid payload or missing required connection field | `E_INVALID_ARG`; no side effects |
| Project, connection revision, or binding revision changed | `E_CONFLICT`; reload/review current owner |
| Disabled connection/binding or unavailable protected credentials | `E_DENIED` or conflict; no outgoing operation |
| Corrupt/future-version config, encryption/persistence failure | Visible failure; preserve prior data |
| Unexpected remote list/PR shape | Upstream error, not a fabricated empty success |
| Anonymous/public Jira version response | Version metadata only, not authenticated business acceptance |
| Jira PAT account differs from pinned actor | Denied; use the original account or create a separate connection |
| Jira OAuth has an invalid instance, unrecognized callback, missing client secret, or a team callback without a paired device | Reject authorization before opening a browser; HTTP Jira and the exact local callback are valid |
| Jira refresh response/save lost or persisted `refreshAttempt` remains | Unknown; require reauthorization and retain original mutation receipts |
| Notification network interruption or unreadable response | `uncertain` receipt; no automatic resend |
| Vendor business result code is nonzero | Failed receipt; show sanitized code, not raw response/secret URL |
| Work item or destination changed since preview | Conflict before creating a send receipt or invoking transport |

## 5. Good / Base / Bad Cases

- Good: a new repository manifest and its typed factory appear in the default directory. Metadata reads do not start jobs or load repository SDKs.
- Base: the three GitLab presentation roles share one provider ID and one protected connection owner.
- Bad: selecting another workspace during module loading cannot transfer a pending write to the new connection.

- Desktop runtime skew is distinct from browser preview: a base `window.crux` without complete `integrations` methods means the loaded preload is outdated. Missing `integration:*` handlers mean the loaded main process is outdated. Classify these separately and give a full application restart instruction; a renderer-only refresh cannot load new main handlers. Config forms remain inspectable, but saving still requires the real bridge. Never simulate persistence or store draft credentials in browser storage.

- Good: two Jira instances have `PROJ-1`; namespace matching and directory suffixes keep their imports separate.
- Base: a global legacy Jira connection is shown explicitly when the project has never bound its own source.
- Bad: a legacy key has neither namespace nor source URL; require an explicit repair instead of selecting an arbitrary task.
- Good: disable a connection while retaining the work item's remote source link and cached association metadata.
- Bad: a 200 response with a nonzero Feishu/DingTalk code cannot become a delivered receipt.
- Good: switching projects discards old UI reads; Jira page cleanup cancels its outstanding sender-scoped read.

## 6. Required Verification Points

In a separate OS TEMP copy, exercise a new connector through the shared directory, native actions and protected repository. Cover concurrent first access, dependency rejection, rollback, late cancellation, stale revisions, disabling and removal. Use controlled transports for signing and business-code checks. Run `npm run check:all` and verify that the production daemon loads each required chunk.

Start the same isolated profile with a connector present, absent and restored. Include both an enabled connection and a deletion marker. Save another provider during the absence. Verify the original connection ID, revision and credentials after restoration, and verify that the deleted connection stays deleted.

Run the applicable production checks (`check:acpx`, `check:ui`, `typecheck`, `build`, plus team-service typecheck/build when changed). Keep validation scripts, fixtures, mocks, screenshots and reports only in OS TEMP; do not stage or commit them. Cover CJS/ESM SDK loading, proxy/cancellation behavior, strict persistence failures, source namespace ambiguity, reference upsert/unlink identity, credential patch semantics and vendor result envelopes. Controlled-provider verification and authenticated live-provider acceptance are separate; neither a public metadata response nor a simulated token response proves a real Jira login or mutation.

Verify HTTP/HTTPS across Basic/PAT/OAuth, ports and context paths, `/myself` identity fencing, exact local and legacy team callbacks, one-use state, invalid/duplicate callbacks, port conflicts, cancellation, stale revisions, concurrent refresh, durable unknown refresh markers and GUI-independent access. Assert that stored Jira secrets and tokens are never returned to renderer or sent to the team relay, and that authentication does not replay a comment or transition. Real Jira acceptance must separately confirm code/refresh form-body interoperability, required HTTP administrator properties, registered callback routing and the designated live user.

## 7. Wrong vs Correct

Resolve a tracker with `(await integrationRegistry.activate(scope.providerId)).tracker` after checking `task.tracker`. A second mutable tracker map can silently replace an existing owner or attach the wrong credentials.

Wrong: identify a Jira source by issue key, pass saved credentials back to renderer, call a global SDK from a component, or retry an unknown POST.

Correct: resolve captured project/binding/revision in main, delegate to a capability adapter, return redacted DTOs and truthful partial/uncertain results, and preserve explicit user intent for writes.
