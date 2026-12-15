# Identity and tokens

**Status:** Proposed for review, 29 November 2026. Details [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) (proposed). Builds on [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md), [ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md) and [ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) (proposed), the [connectors design](2026-11-29-connectors-and-azure-devops-design.md) and the [BYOC runner design](2026-11-29-byoc-runner-design.md#tokens-and-rotation).

Factory-side names (tables, columns, routes, codes, settings) are proposed. Run states and Needs you kinds are ADR 0018's; change notices are ADR 0020's.

## Intent

On `main` the owner approves the factory's GitHub App three times, and a second identity mode with client secrets serves `<tenant>.ghe.com` and Azure DevOps. This design gives one model: one approval at sign-in for all the factory does on its own host, one grant per runner and per Azure DevOps organization, and one token service that refreshes, rotates and revokes them all.

**Done when**, on fresh hosted and desktop factories: one device flow claims the factory and gives it sign-in, connections and Copilot; a runner pairs and pushes with its own grant; an Azure DevOps organization connects through Entra; refreshes, refusals, renewals and revocations behave as below with the factory killed at every step; and no token appears outside the vault and memory.

## Goals and non-goals

**Goals:** one approval at setup; grants that never cross hosts; one refresh in flight per grant; a reason and a fix for every failure; the legacy identity mode retired.

**Non-goals:** other users or roles (ADR 0011); GitHub Enterprise Server; personal access tokens, installation tokens, service principals; a client secret for the App, unless spike I2 forces one; step-up sign-in; rotating the vault key; webhooks.

## Platform facts this design relies on

Checked 29 November 2026.

| Fact | Source |
|---|---|
| App user tokens (`ghu_`) last 8 hours, refresh tokens (`ghr_`) 6 months, unless the App opts out. A refresh (`POST https://github.com/login/oauth/access_token`, `grant_type=refresh_token`) returns a new pair and ends the old; it needs `client_secret`, except for device-flow tokens | [Refreshing tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens) |
| Device flow: the code lasts 900 s; poll at the returned interval (5 s by default); `slow_down` adds 5 s; errors `authorization_pending`, `slow_down`, `expired_token`, `access_denied`, `device_flow_disabled`. A user token does what the App's and the user's permissions both allow, where the App is installed | [User access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) |
| `DELETE /applications/{client_id}/token` and `/grant` need Basic auth with the client ID and secret; without it a factory can only forget its tokens and send the owner to "Authorized GitHub Apps" | [OAuth applications API](https://docs.github.com/en/rest/apps/oauth-applications) |
| A user token spends the user's 5,000 requests per hour, shared with the user's other tokens and apps | [Rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) |
| The agent tasks API accepts user-to-server tokens only | [Cloud agent API](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-via-the-api) |
| Entra access tokens last 60 to 90 minutes, refresh tokens 90 days (24 hours for single-page apps). Revoking sign-in sessions ends refresh tokens; access tokens live until expiry, except under continuous access evaluation (CAE) | [Refresh tokens](https://learn.microsoft.com/en-us/entra/identity-platform/refresh-tokens) |
| Azure DevOps supports CAE: it may reject a token early, and clients must handle a 401 with a claims challenge | [Azure DevOps and Conditional Access](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/conditional-access-policies) |
| Entra has the device authorization grant; Azure DevOps takes its tokens for `499b84ac-1321-427f-aa17-267ca6975798`; a refresh doesn't revoke the old token | General knowledge; [connectors design](2026-11-29-connectors-and-azure-devops-design.md) |

**Assumptions**, each confirmed by a [spike](#proofs-and-spikes-before-building):

| ID | Assumption | Spike |
|---|---|---|
| A1 | Many device-flow chains of one account and App coexist; refreshing one leaves the rest; new ones don't revoke old ones | I2 |
| A2 | Revoking the App under "Authorized GitHub Apps" ends every chain, runners' included | I2 |
| A3 | A refresh answer gives both lifetimes, and a new refresh token gets a fresh 6 months | I1 |
| A4 | Refresh errors tell a refused refresh token from a transient failure, not expired from revoked | I1 |
| A5 | SDK 1.0.34 takes a device-flow user token as a token login, with or without an installation | I3 |
| A6 | The Copilot runtime wants over an hour on its token (BYOC design); SDK 1.0.34 can't swap a running session's token | I3 |
| A7 | An App on a `<tenant>.ghe.com` tenant has the device flow there, and the SDK reaches Copilot for it | I4 |
| A8 | Each Entra refresh returns a new refresh token whose 90 days start again | CN2 |
| A9 | The factory's Entra client can declare claims-challenge support; a refresh with the claims succeeds or needs a new sign-in | I5 |

## Design

### Grants and purposes

A **grant** is a delegation the owner gives the factory, held as one token chain. A **purpose** is what a call uses one for. Every call names its purpose; the token service maps it to a grant.

| Grant | Platform | Purposes | How many | Created by |
|---|---|---|---|---|
| Owner grant | GitHub | `sign_in`, `connection`, `copilot` | One live | The claim's device flow; renewed by every later sign-in |
| BYOC grant | GitHub | `runner` | One live per runner | The device flow at pairing ([S7](../../architecture/diagrams/s7-pair-a-runner.md)) |
| Organization grant | Entra | `entra_organization` | One per Azure DevOps organization | Entra's device flow at the first connection there (ADR 0015) |

Every user token of the App reaches the same things and spends the same hourly budget, so separate grants buy only separate rotation and revocation: one grant per host that holds tokens.

| Call | Purpose | Grant | Token goes to |
|---|---|---|---|
| Reading the account after a device flow | `sign_in` | The flow's token, which becomes the owner grant | Server |
| Installations, sync, polling, connector writes (BYOC filing and pull requests too), and GitHub-managed's assignments, agent tasks API, `@copilot` comments, Copilot code review, held workflow runs | `connection` | Owner | Server |
| Factory-managed clone and push, plugin fetch | `connection` | Owner | git on the factory host |
| Copilot check, task sessions, drafting sessions | `copilot` | Owner | A Copilot runtime child, over stdio |
| A BYOC session's model calls; the runner's clone and push on GitHub | `runner` | The runner's BYOC grant (for git too, amending ADR 0009) | Runner memory, the container; git on the runner host |
| Azure DevOps calls and git, factory or runner | `entra_organization` | The organization's grant | Server; git on a host |
| MCP servers | — | None: MCP secrets ([ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md)) | Factory MCP gateway |

Callers ask the token service for a purpose and a holder (a call, a git command, a Copilot runtime or a task session), which sets the margin; it answers with a token or `GRANT_MISSING`, `GRANT_EXPIRED` or `GRANT_REVOKED`.

### Grant states

| State | Meaning | Issues tokens | Leaves when |
|---|---|---|---|
| `active` | The live chain of its kind | Yes | Renewed (→ `retired`), refused (→ `needs_renewal`), revoked |
| `needs_renewal` | The platform refused its refresh token, or a just-refreshed token got a 401 | No | Renewed with the same account (→ `retired`, beside a new `active` grant), revoked |
| `retired` | A newer chain replaced it; rotated away once no holder uses it | No | Terminal |
| `revoked` | The owner revoked it, or unpaired its runner | No | Terminal |

Organization grants use `active`, `needs_renewal` and `revoked`: an Entra refresh doesn't end old tokens, so a renewal replaces the refresh token in place.

### Flows

**Claim** ([S1](../../architecture/diagrams/s1-sign-in-claim-and-grants.md)), as on `main`:

1. Hosted: the operator runs `setup-code`; the code lasts 10 minutes, kept as a digest, tries rate-limited; the owner enters it at `/setup`. Desktop: the supervisor authorizes the claim on its private channel (designed, unwired on `main`). Local development claims as hosted.
2. A `sign_in` flow starts GitHub's device flow with the App's client ID; the portal shows the code, the link and the expiry.
3. With the tokens, the factory reads the account (host and immutable id) and checks for a refresh token.
4. `complete` binds the owner (`management_owner`), records the **owner grant**, opens a new portal session and runs the Copilot check. *Wave 3 change:* this flow is also the owner grant, so connections and Copilot need no second approval.

**Later sign-ins** run the same flow. Another account or host ends with `409 OWNER_MISMATCH`, its tokens discarded unused. The owner's account renews the owner grant: the new chain becomes `active`, and the old one is `retired`, or deleted at once if it needed renewal.

**Two accounts.** An owner with a personal account on github.com and an Enterprise Managed Users account on `<tenant>.ghe.com` runs two factories. A grant on a second host would be a second identity acting in one factory (ADR 0011 rule 1), so it is refused.

**Connecting a GitHub repository** needs no device flow: with the owner grant, the factory checks that an installation of the App covers the repository, as `main` does; else `PERMISSION_MISSING` with a link to install it. Another host is `422 REPOSITORY_URL_UNSUPPORTED` (ADR 0015).

**Copilot check**, after a claim, sign-in or renewal, daily, and after a Copilot auth error: as on `main`, a fresh `CopilotClient` with the owner grant's token and `useLoggedInUser: false`, then auth status, models and quota. No token login: `COPILOT_REAUTH_REQUIRED`; no Copilot: `COPILOT_ENTITLEMENT_MISSING` (its signal is spike I3's). Probes read the stored result.

**BYOC grant:** pairing as in S7, but the grant also serves the runner's git on GitHub, so the token broker issues it for clones and pushes. While it needs renewal, `byoc` marks its runner `needs_copilot` ([M4](../../architecture/diagrams/m4-runner-and-lease-states.md)), which gets no offers.

**Organization grant:** ADR 0015's flow, with this design's states, reasons and revocation. Authorization code with PKCE is built only if spike CN2 finds tenants refusing the device flow, and only where it needs no secret (assumption, CN2: a hosted factory would need a confidential client, or single-page-app tokens that last 24 hours).

**Renewal items.** When a grant needs renewal, `identity` opens one factory-scoped `grant_renewal` item for that grant (owner, BYOC or organization) through the run engine's Needs you port. It names the grant, reads "Sign in to GitHub again", "Approve Copilot again for {runner}" or "Sign in to Microsoft again for {organization}", and lists the waiting runs; it resolves when the grant is renewed and closes when the grant is revoked or its runner unpaired. Each run that waits on the grant is `needs_auth` with its own run-scoped `grant_renewal` item, its blocker, naming the grant; that item resolves by evidence after the renewal.

**Device-flow outcomes** (`management_flows`; one active flow per portal session, as on `main`):

| The platform answers | The flow |
|---|---|
| `authorization_pending`, `slow_down` | `pending` (`slow_down` adds 5 s) |
| `expired_token`, or 900 s passed; `access_denied` | `expired`; `cancelled` |
| `device_flow_disabled` | `failed`, `DEVICE_FLOW_DISABLED` |
| Another account or host; no refresh token | `failed`, `OWNER_MISMATCH` or `TOKEN_EXPIRY_OFF`; tokens discarded (the owner can revoke a non-expiring one on GitHub) |
| The owner's tokens | `ready`, in the vault under the flow's `credential_ref` until `complete` |

Entra maps the same way (assumption, CN2). A flow ends with its portal session and resumes after a restart until it expires.

### Lifetimes, refresh and holders

| | GitHub (owner and BYOC grants) | Entra (organization grants) |
|---|---|---|
| Access, refresh token | 8 hours, 6 months (required) | 60 to 90 minutes, 90 days (A8) |
| A refresh needs | Refresh token and client ID, no secret | Refresh token and the owner's Entra client ID |
| After a refresh | The old pair stops working | The old access token works until it expires |
| Early end | A refresh elsewhere; revoking the App on GitHub | CAE: a 401 with a claims challenge |

**Rules:**

1. **One refresh in flight per grant;** other callers wait for its result.
2. **Store first:** the rotated pair is written in place, in one immediate vault transaction, as the platform answers and before any caller sees it.
3. **Margins:** a GitHub token handed to a Copilot runtime has at least 70 minutes left (the BYOC design's rule); a task session starts with at least 3 hours, so ADR 0013's active cap and question waits fit with 70 minutes to spare; the factory's own calls and git refresh below 10 minutes (the connectors design's rule).
4. **A 401** on GitHub refreshes once and retries once; a second 401 means `needs_renewal`. An Azure DevOps claims challenge refreshes with the claims (A9); a refusal means `needs_renewal`.
5. **Holders:** a GitHub refresh ends the old token everywhere. Runners get the new one through `token.rotated` (ADR 0009). On the factory host, until spike I3 shows a running session can take a new token, no refresh happens under a task session above the 10-minute floor, and idle drafting sessions close first (they resume from their stored conversation).
6. **Keep-alive:** an idle grant is refreshed when its refresh token has 30 days left, under rule 5.
7. **Transient failures** back off from 1 s to 5 minutes without changing the state. Deadlines are absolute times from the factory's clock, so a clock jump causes an early refresh or a 401.

**A refused refresh** marks the grant `needs_renewal` with `GRANT_EXPIRED`: runs that need it move to `needs_auth` and keep their `resume_state` ([ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)); the grant's factory-scoped `grant_renewal` and each waiting run's own open as [Renewal items](#flows) says; a `grant.changed` notice goes out with `grantId`, `grantKind` (`owner`, `runner`, `organization`) and `state` ([ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)). Renewal with the same account resolves the grant's item and resumes the runs, whose own items resolve by evidence.

### Revocation and retirement

**Revoke** (`DELETE /api/grants/{id}`, or unpairing a runner), in an order a restart can finish:

1. Mark the grant `revoked`; nothing more is issued.
2. GitHub: refresh once and discard the answer. Every copy of the old access token stops working, and so does the refresh token in every backup.
3. Delete the vault entry.
4. Runs that need it go to `needs_auth` with `GRANT_REVOKED`, each with its run-scoped `grant_renewal`; the grant's factory-scoped item, if open, closes; `grant.changed` goes out. Revoking the owner grant ends every portal session; unpairing sends `runner.unpaired` (ADR 0009).

Entra skips step 2: issued tokens live up to 90 minutes unless Azure DevOps rejects them, and the owner can revoke the account's sessions with Microsoft. GitHub's revoke API needs the client secret, so the portal says the App stays under "Authorized GitHub Apps", where revoking ends every grant (A2).

**Retire**, after a renewal: the old chain issues nothing; once no local session or check holds its token, it is refreshed once, the answer discarded and the entry deleted. A restart finishes pending revocations and retirements first.

### Custody

[ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) draws the zones; the [threat model](../../architecture/threat-model.md) the threats.

| Holder | Holds | Until |
|---|---|---|
| Vault | Every grant's tokens, MCP secrets | Retired or revoked |
| Factory server process | A decrypted token for one call; a refresh token during a refresh | The call ends |
| Vault key | `management-vault.key` (hosted) or DPAPI over a pipe (desktop) | Never in a database |
| Copilot runtime child, factory host | The owner grant's access token, over stdio | Its session ends; dead at the next rotation |
| git on a host | One access token, from a one-shot credential helper | One command |
| Runner host process | Its BYOC grant's token; Entra tokens per clone or push; memory only | `token.rotated` or the lease's end |
| Session container | Its runner's Copilot token, readable by the agent | The next rotation (ADR 0009's accepted risk) |
| Factory MCP gateway | MCP secrets, no grant | ADR 0017 |
| Portal | The cookie and CSRF token, never a platform token | The portal session's end |
| Gateway, relay, events, logs, `factory.sqlite`, DTOs, URLs, files | Nothing | — |

The owner grant never leaves the factory host except to GitHub and the Copilot service; a BYOC grant never leaves its runner; no container gets an owner grant or an Azure DevOps token.

### The vault

`main`'s vault stays (ADR 0004): AES-256-GCM entries under fresh nonces, bound to `[ref, binding]`, and a marker that refuses a wrong key. On top:

- A grant's entry holds `{accessToken, refreshToken, expiresAt, refreshExpiresAt}`, bound to `grant:<id>` (`main`'s grant binding wasn't read).
- A refresh **replaces the entry in place**: same `id` and binding, a fresh nonce, one `UPDATE` in one immediate transaction (a new `replace` beside `put`, `get` and `delete`). `factory.sqlite` gets only `refreshed_at`, after.
- Creating, renewing, retiring and revoking touch both files, so ADR 0004's pair backup stays.
- **Restoring the vault** brings back GitHub refresh tokens rotated since: those grants need renewal; organization grants usually keep working (A8). The [data model](../../architecture/data-model.md)'s backup procedure links here.
- The key comes from `management-vault.key` (hosted) or DPAPI through the supervisor (desktop); a missing or wrong key stops the start (ADR 0004).

### Portal sessions and CSRF

- `main`'s opaque `factory_session` cookie stays, host-only and `SameSite=Lax` (PR #19's notes on `main`), its hash in `portal_sessions`. Unsafe calls need the factory's `Origin` and the session's `X-CSRF-Token` (`GET /api/auth/csrf`).
- Signing in replaces the anonymous session with a new cookie and CSRF token, so a planted cookie never becomes the owner's.
- **Lifetimes:** 3 days idle (`last_seen_at`, written at most once a minute; event streams and the portal's automatic re-reads don't count as activity, as the [events design](2026-11-29-events-and-live-updates-design.md) says), 14 days in all; values in Settings › Factory, never zero (ADR 0011 rule 8): idle 1 hour to 7 days, total 1 to 30 days.
- **When one ends** (expiry, sign-out, revoking the owner grant, a rebind, an owner change): its event streams close (ADR 0020), its pending flows are cancelled, and the next request gets `401` (ADR 0005's `AUTH_REQUIRED`). Runs, Needs you items and grants don't change. On desktop the sidecar still refuses requests without the supervisor's channel token.

### Rebind and owner change

- **App rebind** (`rebind-github-app`, as on `main`: stopped, backed up, same owner account). Added: the old App's GitHub grants are retired, rotated away with the old client ID while that App exists; portal sessions end; the next sign-in creates the owner grant; `identity` opens a factory-scoped `grant_renewal` for each runner's BYOC grant.
- **Owner change** (ADR 0011 rule 3, on the rebind path): stop and back up; revoke every GitHub grant; delete every vault entry, MCP secrets included; unpair every runner; end every portal session; retire every connection; clear `management_owner`. Runs and drafts stay as history; the new owner claims with a new setup code.

### The legacy identity mode

**Today** (`main`): `FACTORY_IDENTITY_CONFIG_FILE` lists an App registration and client secret per purpose, plus Azure DevOps; sign-in is authorization code with PKCE and the secret (`oauth_intents`, `GET /auth/{provider}/callback`); it reaches `<tenant>.ghe.com` and Azure DevOps; its key is a mounted file; `legacy_portal_claims` seeds older owners. PR #21's stores answer 404 there, against ADR 0011 rule 4.

**Retirement:**

1. ADR 0015's organization grants land: Azure DevOps works in the App mode.
2. Spike I4 proves `<tenant>.ghe.com` in the App mode; the pull request that adds it deletes the legacy mode, its routes, `oauth_intents`, `legacy_portal_claims` and the mounted-key path.
3. It merges before ADR 0018's first pull request, since a run must work in every mode (ADR 0011 rule 4).
4. A legacy instance moves by configuring the App's client ID and claiming with the same account; the identity matches by host and immutable id, so connections and history stay.

If I4 fails, `<tenant>.ghe.com` leaves the supported platforms, and the legacy mode still goes.

## Records and invariants

Migrations named as [ADR 0021](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) says, one per owning module; the [data model](../../architecture/data-model.md) names each table's owner. This design's changes take three files first: `YYYYMMDDHHMMSS-connectors-drop-access-grant.sql` (`connection_access`), which sorts before `YYYYMMDDHHMMSS-identity-owner-grant.sql` (`delegated_grants` rebuilt for `kind = 'owner'` only, `copilot_defaults`, `portal_sessions`, `management_flows`) because its foreign key into `delegated_grants` names `purpose`, and `YYYYMMDDHHMMSS-management-drop-repository-enabled.sql` (`management_settings`). Removing the legacy mode adds `YYYYMMDDHHMMSS-identity-drop-legacy-mode.sql` (`oauth_intents`, `legacy_portal_claims`). BYOC grants exist only once BYOC does: `YYYYMMDDHHMMSS-identity-byoc-grants.sql`, timestamped after the `byoc` migration that creates `runners`, rebuilds `delegated_grants` again for `kind = 'runner'` and `runner_id`, since SQLite can't add a foreign key in place. ADR 0015's two tables come with the connectors design's migrations.

| Table | Change |
|---|---|
| `delegated_grants` (002) | `purpose` becomes `kind` (`owner`, `runner`); new `runner_id`, `state`, `state_reason`, `created_at`, `refreshed_at`, `copilot_state`, `copilot_checked_at`; partial unique indexes for one live owner grant and one live grant per runner |
| `connection_access` (002) | `grant_id` and `purpose` go: GitHub connections use the live owner grant, Azure DevOps ones their organization grant |
| `copilot_defaults` (002) | Dropped |
| `portal_sessions` (002) | New `created_at`, `last_seen_at`, `absolute_expires_at` |
| `oauth_intents`, `legacy_portal_claims` (002) | Dropped with the legacy mode (their use read from their names) |
| `management_flows` (005) | Also Entra flows and renewals; new `outcome_code` |
| `management_settings` (005) | `repository_enabled` goes: access comes with the owner grant, and ADR 0011 rule 4 forbids a switch (meaning read from the name) |
| `azure_devops_grants`, `credential_issuances` (ADR 0015) | States `active`, `needs_renewal`, `revoked`; every token issued outside the server recorded, GitHub's too, never the token |

The `identity-owner-grant` file keeps the newest live grant of `main`'s three as the owner grant and retires the others.

1. At most one live owner grant, one live BYOC grant per runner, one grant per organization.
2. Every GitHub grant belongs to the account and host in `management_owner`.
3. Refresh tokens live only in the vault, and in server memory during a refresh.
4. A refresh is one vault transaction, written before the new token is used.
5. A `revoked` or `retired` grant issues nothing and, once its procedure ends, has no vault entry.
6. No token in `factory.sqlite`, logs, events, DTOs, URLs, process arguments or files.

## HTTP and protocol additions

These are proposals. For current behavior see the [management routes](../../../src/server/http/management-routes.ts)
and [separate grants](../../architecture/diagrams/s1-sign-in-claim-and-grants.md).

| Method and path | Contract |
|---|---|
| `POST /api/authorization/flows` (exists) | Intents `sign_in {hostId}`, `connect {repositoryUrl}` (a device flow only for a new Azure DevOps organization), `renew {grantId}`; `link_copilot`, `reconnect_copilot`, `reconnect` retire. A runner's flow starts at the BYOC design's `POST /api/runners/{id}/copilot-grant` |
| `POST /api/authorization/flows/{id}/complete` (exists) | Records or renews the grant; `409 OWNER_MISMATCH`; Entra's `409 CONNECTION_ACCOUNT_CONFLICT` |
| `GET /api/grants` | Every grant: `kind` (`owner`, `runner`, `organization`), purposes, account, host or organization, runner, state, reason, last refresh, Copilot state; never a token |
| `DELETE /api/grants/{id}` | Revokes; `200` with the waiting runs, the same on repeat; never refused. Replaces `/api/settings/platform-grants` and `409 GRANT_IN_USE` (connectors design) |
| `GET`, `DELETE /api/auth/sessions` | The portal sessions; sign out everywhere |
| `PUT /api/copilot/accounts/default` (exists) | Retires, with `StartRun.copilotAccountId` |

| Code | Kind | Meaning |
|---|---|---|
| `OWNER_MISMATCH` | `409` | A device flow finished with another account or host |
| `GRANT_EXPIRED` | Reason | The platform refused the refresh token; replaces the connectors design's `REAUTH_REQUIRED` |
| `GRANT_REVOKED` | Reason | The owner revoked the grant or unpaired its runner |
| `COPILOT_REAUTH_REQUIRED` | Reason (`main`) | The SDK's auth check reports no token login |
| `COPILOT_ENTITLEMENT_MISSING` | Reason (new) | The account has no Copilot access |
| `DEVICE_FLOW_DISABLED`, `TOKEN_EXPIRY_OFF` | Flow outcome (new) | The App blocks the device flow, or its tokens never expire |
| `AUTH_REQUIRED` | `401` (ADR 0005) | No valid portal session |

Reasons travel in `409 CAPABILITY_UNAVAILABLE` (ADR 0011 rule 6), a `needs_auth` run's `state_reason` and its `grant_renewal` item; `GRANT_MISSING` stays as the contract spec has it. `main`'s `COPILOT_REPO_IDENTITY_MISMATCH` retires.

## Failure handling and recovery

| Case | What happens |
|---|---|
| A crash between GitHub's refresh answer and the vault write | The new pair is lost and the old refresh token dead: `needs_renewal`. The window is one synchronous write |
| A refresh refused right after a restart | Re-read the entry once; use it if it changed since the refresh began, else `needs_renewal` |
| A grant revoked mid-run | Runs wait in `needs_auth`; effects in flight settle by evidence after renewal (ADR 0018); `token.get` is refused |
| A task session outlives its margin | The floor refresh ends its token; the run goes to `needs_attention`, workspace kept (ADR 0013) |
| A vault key missing or wrong | The factory doesn't start (ADR 0004) |
| A stranger's device flow on a hosted portal | `OWNER_MISMATCH`, tokens discarded, the attempt audited |

## Trust and permissions

- The App asks for the union of every runtime's permissions ([connectors design](2026-11-29-connectors-and-azure-devops-design.md#trust-and-permissions)); every token reaches the same, one grant or three.
- **Device-code phishing** (`main`'s research): anyone who reaches a hosted portal can start a sign-in and ask the owner to approve its code. The code page says to enter only codes started in this browser, flow starts are rate-limited (`management_flow_admission`), and [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) owns the threat.
- The factory-managed runtime child holds the owner grant's token beside the vault and its key; file-tool confinement (ADR 0013) and ADR 0023's zones are the boundary.

## Portal

PR #20's terms (https://github.com/arolariu/software-factory/pull/20).

- **Sign in** (`/setup` for the claim, else any page when signed out): the code, GitHub's link, the expiry, "Software Factory will act as you on GitHub where its App is installed, and use your Copilot plan", and "Enter only a code you started in this browser."
- **Settings › Account:** the account; **GitHub access** with its state, last refresh, Copilot status, **Sign in again** (where the owner grant is renewed; a menu may link here) and **Revoke**, which lists the runs that will wait; portal sessions with **Sign out everywhere**.
- **Settings › Runners:** each BYOC grant, **Approve again**, **Unpair**. **Settings › Connections:** each organization grant, **Sign in again**, **Disconnect** (issued tokens may work 90 more minutes). **Settings › Factory:** the App and Entra client IDs, the session lifetimes. **Settings › Copilot:** models and quota, no account choice.
- **Needs you:** one entry per grant, its factory-scoped `grant_renewal`, reading "Sign in to GitHub again", "Approve Copilot again for {runner}" or "Sign in to Microsoft again for {organization}", with the code inline and the waiting runs under it, each `needs_auth` with its own run-scoped `grant_renewal` as its blocker.

| Reason | The owner sees | Fix |
|---|---|---|
| `GRANT_EXPIRED` | GitHub (or Microsoft) no longer accepts the factory's access | Sign in again with the same account |
| `GRANT_REVOKED` | You revoked this access on {date} | Grant it again |
| `COPILOT_REAUTH_REQUIRED` | Copilot doesn't accept the factory's sign-in | Sign in again, then check the App's permissions |
| `COPILOT_ENTITLEMENT_MISSING` | Your GitHub account has no Copilot access | Get Copilot for {account}, then check again |
| `OWNER_MISMATCH` | {login} isn't this factory's owner | Sign in as {owner}; another account needs its own factory |
| `DEVICE_FLOW_DISABLED`, `TOKEN_EXPIRY_OFF` | The GitHub App blocks device sign-in, or its tokens never expire | Turn on device flow and expiring tokens in the App's settings |

## Proofs and spikes before building

A failed spike blocks merging what depends on it (ADR 0011 rule 5).

- **I1 · GitHub refresh:** a device-flow token refreshes without the secret; the answer's lifetimes (A3); the old tokens refused right after; errors for a used, expired and revoked refresh token (A4).
- **I2 · Many chains:** twelve device flows for one account all keep refreshing (A1); revoking under "Authorized GitHub Apps" ends them all (A2). If GitHub caps live tokens, the owner chooses between giving the factory the App's client secret and fewer sign-ins.
- **I3 · Copilot with the owner grant** (with ADR 0013's F1): a token login with and without an installation (A5); the signal for a missing entitlement; the lifetime the runtime wants, and whether a running session takes a new token (A6).
- **I4 · `<tenant>.ghe.com`:** device flow, refresh and the SDK with an App on a tenant (A7); an Enterprise Managed Users account on github.com; IP allow lists.
- **I5 · Entra CAE** (with CN2): after revoking the account's sessions, Azure DevOps refuses a token with a claims challenge, and a refresh with the claims answers it (A9).
- **I6 · Desktop claim:** the supervisor authorizes the claim on its channel, and the device flow completes in the desktop window.

## Acceptance

1. A setup code and one device flow claim a fresh factory and run the Copilot check; a covered repository connects, a factory-managed run starts and a drafting session answers, with no other approval.
2. A device flow of another account or host ends with `409 OWNER_MISMATCH`, one without a refresh token with `TOKEN_EXPIRY_OFF`, and neither stores a token.
3. Concurrent callers of a grant due for refresh cause one refresh, all get the new token, and one vault row changes in place.
4. Killing the factory between a GitHub refresh answer and the vault write leaves the grant `needs_renewal` with one factory-scoped `grant_renewal` after the restart, and everything else works.
5. A refused refresh moves the runs that need the grant to `needs_auth` with `GRANT_EXPIRED`, each with its own `grant_renewal`, listed under the grant's one item; renewal with the same account resolves the grant's item and returns the runs to their `resume_state`.
6. Revoking the owner grant ends every portal session, makes the old access token answer 401 (I1) and leaves no vault entry; a crash at any step is finished on restart. Unpairing a runner does the same for its BYOC grant.
7. Revoking an organization grant deletes its refresh token, and the portal warns that issued tokens may last up to 90 minutes.
8. A task session never starts with less than 3 hours on its token, and no refresh ends that token above the 10-minute floor.
9. A runner clones and pushes on GitHub with its BYOC grant; no owner-grant token reaches a runner or a container.
10. A portal session ends after 3 days idle or 14 in all; its streams close, its flows cancel, and running runs continue. An unsafe call without the factory's `Origin` or the session's `X-CSRF-Token` is refused.
11. After a rebind, every GitHub grant is retired and each runner's BYOC grant has one factory-scoped `grant_renewal`; the owner is unchanged.
12. A planted-token scan after a full run on each runtime finds no token outside the vault, and every issuance outside the server has a record.
13. With the legacy mode removed, nothing reads `FACTORY_IDENTITY_CONFIG_FILE`, and `oauth_intents` and `legacy_portal_claims` are gone.

## Left to the builder

The layout of `src/server/identity/`; the vault's `replace` signature; timers within the rules; HTTP shapes beyond the fields above; the owner-change command; fix texts (the API spec owns the wording).

## References

- ADRs [0004](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md), [0005](../../adr/0005-how-the-parts-connect.md), [0013](../../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md), [0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md), and those linked above.
- Specs: [runtime contract](2026-11-29-runtime-contract-design.md) · [persistent drafting proposal](2026-11-29-factory-managed-runtime-and-drafting-design.md) · [GitHub-managed sequence](../../architecture/diagrams/s5-github-managed-run.md) · [BYOC runs](2026-11-29-byoc-runs-and-dispatch-design.md) · [events](2026-11-29-events-and-live-updates-design.md) · [deployment modes](../../architecture/README.md#deployment)
- [S1](../../architecture/diagrams/s1-sign-in-claim-and-grants.md) · [S12](../../architecture/diagrams/s12-token-lifecycle.md) · [Glossary](../../../GLOSSARY.md)
- `main` (d690a20): migrations 002, 004, 005; `src/server/identity/credentials.ts`; `docs/superpowers/research/2026-11-27-interactive-management-plane.md`. PR #22, ruling R17: https://github.com/arolariu/software-factory/pull/22
