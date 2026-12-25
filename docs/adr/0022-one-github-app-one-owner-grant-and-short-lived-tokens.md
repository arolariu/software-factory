---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: ["0005 point 3", "0005 point 5"]
amended_by: ["0033", "0039"]
---

# The factory uses one GitHub App, one owner grant from sign-in, and short-lived tokens

> **Proposal.** [Sign-in, repository access and Copilot](../architecture/diagrams/s1-sign-in-claim-and-grants.md)
> still require separate approvals.

Signing in with GitHub, through the device flow of the factory's one GitHub App, creates the **owner grant**: one token chain for sign-in, connections and Copilot, so one approval gives the factory all it does on its own host. Each Azure DevOps organization has its own organization grant. Tokens live only in the vault, are refreshed before they expire, and are revoked by rotating them away, since the factory holds no client secret. Portal sessions are not grants: when one ends, runs keep going.

## Context

- **Built today (checked 25 December 2026).** `delegated_grants` holds three device-flow grants of one account, with purposes `portal`, `repository` and `copilot` and no state column, so the owner approves three times. A token is refreshed only after it expires, with one refresh in flight per grant. A rotation writes a new vault entry, points the grant at it and deletes the old one, and a refused refresh marks the grant revoked. A hosted portal session lasts 8 hours, and a desktop one until sign-out ([ADR 0039](0039-the-server-drives-the-desktop-app.md)). `management_owner` enforces one owner, the rebind accepts only the same GitHub account, and device-flow starts are rate-limited. `COPILOT_REAUTH_REQUIRED` exists. Managed setup works on github.com only; the file-configured mode is gone, and [ADR 0033](0033-enterprise-repository-connectors.md)'s connector work has only started, so no build connects to `<tenant>.ghe.com` or Azure DevOps.
- **Not built.** The owner grant and the grant states; `GRANT_EXPIRED`, `GRANT_REVOKED`, `OWNER_MISMATCH`, `COPILOT_ENTITLEMENT_MISSING`, `TOKEN_EXPIRY_OFF` and `DEVICE_FLOW_DISABLED`; the refresh margins and the keep-alive; the in-place vault replace; revoking by refreshing once; `credential_issuances`; the session's idle and total limits; the owner-change procedure. `oauth_intents` and `copilot_defaults` still exist.
- On 29 November 2026 the owner settled that signing in with GitHub gives the factory Copilot, and one owner holds every grant ([ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md)).
- **Platform facts, checked 29 November 2026.**
  - GitHub: user tokens (`ghu_`) last 8 hours and refresh tokens (`ghr_`) 6 months, unless the App opts out. A refresh (`grant_type=refresh_token`) returns a new pair and ends the old one; it needs the client secret, except for device-flow tokens ([refreshing tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)).
  - The device flow's code lasts 900 s; the poll interval is the one returned (5 s by default) and `slow_down` adds 5 s; errors include `authorization_pending`, `expired_token`, `access_denied` and `device_flow_disabled`. A user token does what the App's and the user's permissions both allow, where the App is installed ([user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)).
  - The revoke calls (`DELETE /applications/{client_id}/token` and `/grant`) need Basic auth with the client secret. Without it a factory can only forget its tokens and send the owner to "Authorized GitHub Apps" ([OAuth applications API](https://docs.github.com/en/rest/apps/oauth-applications)).
  - Every user token of an App has the same reach and shares the user's 5,000 requests an hour ([rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)). The agent tasks API accepts user-to-server tokens only ([cloud agent API](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-via-the-api)).
  - Entra: access tokens last 60 to 90 minutes and refresh tokens 90 days. Revoking sign-in sessions ends refresh tokens; access tokens live until they expire, except under continuous access evaluation (CAE) ([refresh tokens](https://learn.microsoft.com/en-us/entra/identity-platform/refresh-tokens)). Azure DevOps supports CAE: it may reject a token early with a claims challenge ([Conditional Access](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/conditional-access-policies)). Entra has the device authorization grant, and Azure DevOps takes its tokens for resource `499b84ac-1321-427f-aa17-267ca6975798`.
- [ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md) leaves Entra's fallback flow to this record; ADR 0011 left it the legacy mode, since removed.

## Decision

Tags: _[settled]_ decided by the owner on 29 November 2026 · _[default]_ a default the owner accepted on 29 November 2026 · _[proposed]_ new here, open for the owner's decision.

A **grant** is a delegation the owner gives the factory, held as one token chain. A **purpose** is what a call uses a grant for.

### Grants

1. A factory MUST have one owner, and sign-in by any other GitHub account MUST be refused (ADR 0011 rule 1). _[settled]_
2. The factory MUST act on GitHub only with user access tokens of its one GitHub App, obtained through the device flow, never with personal access tokens, installation tokens, ambient CLI credentials or another account's grant. _[proposed]_
3. Signing in with GitHub MUST give the factory access to the Copilot SDK under the owner's Copilot entitlement. The factory MUST check Copilot after a claim, a sign-in or a renewal, daily, and after a Copilot auth error: a fresh `CopilotClient` with the owner grant's token and `useLoggedInUser: false`, then auth status, models and quota. No token login is `COPILOT_REAUTH_REQUIRED`; no Copilot access is `COPILOT_ENTITLEMENT_MISSING` (the SDK's signal for it is spike I3's). Probes read the stored result. _[settled]_
4. The proposed grants are the **owner grant** for `sign_in`, `connection` and `copilot`, and an **organization grant** per Azure DevOps organization for `entra_organization` (ADR 0015). There MUST be at most one live owner grant and one grant per organization. Every call MUST name its purpose and its holder (a call, a git command, a Copilot runtime or a task session); the token service maps them to a grant and a margin, and answers a token or `GRANT_MISSING`, `GRANT_EXPIRED` or `GRANT_REVOKED`. Every user token of the App reaches the same things and spends the same hourly budget, so separate grants would buy only separate rotation and revocation: there is one grant per host that holds tokens. _[proposed]_
5. The device flow that claims the factory MUST create the owner grant, and the factory checks Copilot with it at once. The claim works as on `main`: on a hosted factory the operator runs `setup-code`, which lasts 10 minutes, is kept as a digest and has its tries rate-limited, and the owner enters it at `/setup`; on desktop the supervisor authorizes the claim on its private channel; the factory then reads the account (host and immutable id) and checks for a refresh token. Each later sign-in MUST renew the owner grant: the new chain becomes `active` and the old one is `retired`, or deleted at once if it needed renewal. _[proposed]_
6. Every GitHub grant MUST belong to the owner's account on the owner's host (github.com or one `<tenant>.ghe.com`). Another account or host MUST fail with `409 OWNER_MISMATCH`, its token discarded unused, and a stranger's attempt on a hosted portal is audited; a second account needs a second factory ([ADR 0033](0033-enterprise-repository-connectors.md) proposes linking it instead). _[proposed]_
7. The factory's own GitHub calls, the agent tasks API included, and the Copilot runtimes on the factory host MUST use the owner grant. Azure DevOps calls and git use the organization grant. Connecting a GitHub repository needs no device flow: the factory checks that an installation of the App covers the repository, else `PERMISSION_MISSING` with a link to install it. _[proposed]_

### Tokens

8. Tokens MUST be stored only in the vault, and MUST NOT appear in logs or events (ADR 0004, ADR 0005). _[settled]_
9. Tokens MUST also stay out of `factory.sqlite`, DTOs, URLs, process arguments and files; refresh tokens MUST NOT leave the factory server process, and live only in the vault and in server memory during a refresh. _[proposed]_
10. The factory MUST refresh a grant before its access token expires, one refresh in flight per grant with other callers waiting for its result, and MUST store the rotated pair in place in one immediate vault transaction, as the platform answers and before anyone uses it. _[proposed]_
    - The vault keeps ADR 0004's AES-256-GCM entries bound to `[ref, binding]`. A grant's entry holds `{accessToken, refreshToken, expiresAt, refreshExpiresAt}` bound to `grant:<id>`. A refresh replaces it with a fresh nonce through a new `replace` beside `put`, `get` and `delete`, and `factory.sqlite` gets only `refreshed_at`, after.
    - Margins: 70 minutes left on a GitHub token handed to a Copilot runtime, 3 hours at task-session start (rule 12), 10 minutes for the factory's own calls and git, and at once after a 401 or a claims challenge. A GitHub 401 refreshes once and retries once; a second 401 means `needs_renewal`. An Azure DevOps claims challenge refreshes with the claims, and a refusal means `needs_renewal` (spike I5).
    - An idle grant is refreshed when its refresh token has 30 days left, subject to rule 12.
    - Transient failures back off from 1 s to 5 minutes without changing the state. Deadlines are absolute times from the factory's clock, so a clock jump causes an early refresh or a 401.
    - A crash between GitHub's refresh answer and the vault write loses the new pair and leaves the old refresh token dead, so the grant goes to `needs_renewal`. A refusal right after a restart re-reads the entry once and uses it if it changed since the refresh began.
11. The GitHub App MUST keep its user tokens expiring; a grant without a refresh token MUST be refused with `TOKEN_EXPIRY_OFF`, and `device_flow_disabled` ends the flow with `DEVICE_FLOW_DISABLED`; both discard the tokens. _[proposed]_
12. A GitHub refresh ends the old access token, so the factory MUST give the new one to holders that can take it, and MUST NOT refresh while a task session holds the token unless fewer than 10 minutes remain; a task session starts with at least 3 hours left. Until spike I3 shows that a running session can take a new token, idle drafting sessions close first (they resume from their stored conversation). A task session that outlives its margin loses its token at the floor refresh, and its run goes to `needs_attention` with the workspace kept ([ADR 0030](0030-factory-managed-local-sdk-orchestrator.md)). _[proposed]_
13. A refresh the platform refuses MUST mark the grant `needs_renewal`. The states are `active`; `needs_renewal`, when the platform refused the refresh token or a just-refreshed token got a 401; `retired`, once a newer chain replaced it; and `revoked`, the owner's act. The last two are terminal, and only `active` issues tokens. Organization grants use `active`, `needs_renewal` and `revoked`, because an Entra refresh doesn't end old tokens, so a renewal replaces the refresh token in place. _[proposed]_
    - Runs that need the grant go to `needs_auth` with `GRANT_EXPIRED`, keeping their `resume_state` ([ADR 0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)), each with its own run-scoped `grant_renewal` item as its blocker.
    - One factory-scoped `grant_renewal` Needs you item opens per grant, owner or organization, through the run engine's port. It reads "Sign in to GitHub again" or "Sign in to Microsoft again for {organization}" and lists the waiting runs. It resolves when the grant is renewed and closes when it is revoked.
    - A `grant.changed` notice goes out ([ADR 0020](0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)). Renewal with the same account resolves the grant's item and resumes the runs, whose own items resolve by evidence; any other account gets `OWNER_MISMATCH`.
14. The owner MUST be able to revoke any grant in Settings, even while runs use it, and the request is never refused and gives the same answer when repeated. A revoked or retired grant issues nothing and, once its procedure ends, has no vault entry. The order is one a restart can finish, and a restart finishes pending revocations and retirements first: _[proposed]_
    1. Mark the grant `revoked`.
    2. On GitHub, refresh once and discard the answer. This ends every copy of the old access token, and the refresh token in every backup. On Entra there is nothing to call: delete the refresh token, and issued access tokens live up to 90 minutes unless Azure DevOps rejects them, which the portal says.
    3. Delete the vault entry.
    4. Runs that need the grant go to `needs_auth` with `GRANT_REVOKED`, each with its run-scoped item; the grant's factory-scoped item closes; `grant.changed` goes out. Revoking the owner grant ends every portal session.
    - GitHub's revoke API needs the client secret, so the App stays under "Authorized GitHub Apps", where revoking ends every grant, and the portal says so.
    - A retired chain follows steps 2 and 3 once no local session or check holds its token.
15. The owner grant's tokens MUST NOT leave the factory host except to GitHub and the Copilot service. The holders are: the vault; the server process, which holds a decrypted token for one call; the vault key (`management-vault.key` on hosted, the desktop key store over a pipe on desktop, never a database), where a missing or wrong key stops startup (ADR 0004); a Copilot runtime child, over stdio until its session ends; git, through a one-shot credential helper for one command, with git credentials kept out of SDK sessions; and the HTTPS discovery client, which holds only the confirmed headers for the chosen server, no platform grant. The portal holds only the cookie and the CSRF token. Every token issued outside the server MUST be recorded (`credential_issuances`), never the token itself. _[proposed]_

### Sessions, setup and the legacy mode

16. A portal session MUST stay `main`'s opaque `factory_session` cookie, host-only and `SameSite=Lax`, with its hash in `portal_sessions` and `Origin` and `X-CSRF-Token` checked on unsafe calls. Signing in MUST replace the anonymous session with a new cookie and CSRF token, so a planted cookie never becomes the owner's. It MUST end after 3 days idle or 14 days in all. `last_seen_at` is written at most once a minute, and event streams and the portal's automatic re-reads don't count as activity. Both limits are values in Settings › Factory, never zero (ADR 0011 rule 8): idle from 1 hour to 7 days, total from 1 to 30 days. When one ends (by expiry, sign-out, revoking the owner grant, a rebind or an owner change), its streams close, its pending device flows are cancelled and the next request gets `401 AUTH_REQUIRED`; runs, Needs you items and grants don't change, and runs keep going under their grants. On desktop the sidecar still refuses requests without the supervisor's channel token. _[proposed]_
17. The claim and the App rebind MUST work as on `main`: the rebind runs with the factory stopped and backed up, for the same owner account, ends the portal sessions bound to the old App and cancels pending flows, and leaves every GitHub grant bound to the old App to renew. It SHOULD also retire those grants, rotating them away with the old client ID while that App exists, and the next sign-in creates the owner grant. An owner change (ADR 0011 rule 3, on the rebind path) MUST: stop and back up; revoke every GitHub grant; delete every vault entry, MCP secrets included; end every portal session; retire every connection; and clear `management_owner`. Runs and drafts stay as history, and the new owner claims with a new setup code. The rebind accepts only the same GitHub account today, so the owner change is not an operator command yet. _[proposed]_
18. The legacy identity mode MUST be removed before the first run-model pull request merges. It is removed (see the 2026-12-22 amendment); setting a client ID and claiming an existing database is not an upgrade procedure. The pull request that brings `<tenant>.ghe.com` to the device flow MUST also drop `oauth_intents` and the startup warning about `FACTORY_IDENTITY_CONFIG_FILE`. If spike I4 fails, `<tenant>.ghe.com` leaves the supported platforms instead. _[proposed]_
19. Organization grants MUST use Entra's device flow, which maps its outcomes as GitHub's does. Authorization code with PKCE stays the fallback, built only if spike CN2 (the connectors work, [ADR 0033](0033-enterprise-repository-connectors.md)) finds tenants that refuse the device flow, and only where it needs no client secret. Each Entra refresh is assumed to return a new refresh token whose 90 days start again, and CN2 confirms it. _[proposed]_

## Considered options

- **Three GitHub grants, as on `main`.** Separate rotation and revocation, but three approvals, a sign-in that doesn't give Copilot, and the same reach and rate limit as one grant. Not chosen.
- **One owner grant for GitHub on the factory host.** Chosen for this proposal. Azure DevOps uses a separate organization grant.
- **OAuth web flow with a client secret.** It unlocks the revoke API, but each instance would keep the App's long-lived secret beside the vault, and the web flow isn't secretless. Rotation already ends leaked copies. Rejected; revisit if spike I2 finds that GitHub caps live tokens.
- **Installation tokens for repository writes.** Writes would be the App's, not the owner's (ADR 0011), the agent tasks API takes user tokens only, and the factory would hold the App's private key. Rejected.
- **Keeping the legacy mode.** Two identity paths double what is built and tested, and ADR 0011 rule 4 needs every capability in every mode. Rejected.
- **Discarding a later sign-in's token while the owner grant works.** Simpler, but the owner grant only ages, and a fresh chain needs a revocation. Not chosen.
- **Refreshing whenever a margin passes, even under a running task session.** A GitHub refresh ends the old token, so the session would lose it. Held back until spike I3 shows that a running session can take a new one.
- **Writing a refreshed token as a new vault entry, then deleting the old one** (what the code does today). It changes the grant's `credential_ref` and leaves two entries for a moment. Not chosen: one in-place `replace` keeps the entry's id and binding, runs in one immediate transaction, and leaves `factory.sqlite` with only `refreshed_at`.

## Consequences

- **Good:** one approval sets up sign-in, connections and Copilot, and GitHub-managed needs no second grant for the agent tasks API.
- **Good:** each grant stays on one host, so a rotation never ends another host's tokens, and a leaked GitHub token dies at the next rotation without a client secret.
- **Cost:** `copilot_defaults`, the Copilot account choice (`PUT /api/copilot/accounts/default` and `StartRun.copilotAccountId`) and `COPILOT_REPO_IDENTITY_MISMATCH` go. `GRANT_EXPIRED` replaces `REAUTH_REQUIRED` and `GRANT_REAUTH_REQUIRED`. A vault restored from a backup holds GitHub refresh tokens rotated since, so those grants need renewal; organization grants usually keep working, because an Entra refresh doesn't end old tokens. The [data model](../architecture/data-model.md)'s backup procedure should say so.
- **Cost, records:** `delegated_grants.purpose` becomes `kind` (`owner`) with `state`, `state_reason`, `created_at`, `refreshed_at`, `copilot_state`, `copilot_checked_at` and a partial unique index for one live owner grant. `connection_access` loses `grant_id` and `purpose`: GitHub connections use the live owner grant and Azure DevOps ones their organization grant. `portal_sessions` gains `created_at`, `last_seen_at` and `absolute_expires_at`. `management_flows` also covers Entra flows and renewals, with an `outcome_code`. `management_settings.repository_enabled` goes, because access comes with the owner grant and ADR 0011 rule 4 forbids a switch. `azure_devops_grants` and `credential_issuances` (ADR 0015) get the states `active`, `needs_renewal` and `revoked`. A migration (`identity-owner-grant`, one per owning module as ADR 0021 says) keeps the newest live grant of today's three as the owner grant and retires the others.
- **Cost, routes:** the flow intents become `sign_in`, `connect` (a device flow only for a new Azure DevOps organization) and `renew`; `link_copilot`, `reconnect_copilot` and `reconnect` retire. New routes list the grants (`GET /api/grants`, never a token), revoke one (`DELETE /api/grants/{id}`) and list or end portal sessions (`GET` and `DELETE /api/auth/sessions`). Reasons travel in `409 CAPABILITY_UNAVAILABLE` (ADR 0011 rule 6), a `needs_auth` run's `state_reason` and its `grant_renewal` item.
- **Risk:** every sign-in leaves a token chain that only the owner can end at GitHub, under Authorized GitHub Apps, which ends them all; spike I2 checks whether GitHub caps them. The App asks for the union of every runtime's permissions, and every token reaches the same, whether it is one grant or three.
- **Risk, device-code phishing:** anyone who can reach a hosted portal can start a sign-in and ask the owner to approve its code. Built: the address is fixed to GitHub's, a code shows only in the session that started it, expires within 15 minutes, and flow starts are rate-limited (`management_flow_admission`; threat model B6.11). Proposed: the code page says to enter only a code started in this browser. [ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) owns the threat.
- **Risk, the runtime child:** the factory-managed runtime child holds the owner grant's token on the same host as the vault and its key. Its shell commands run as the factory's OS user without a sandbox (ADR 0030 rule 10); ADR 0023's zones are the boundary.
- **Out of scope:** other users or roles (ADR 0011), GitHub Enterprise Server, personal access tokens, installation tokens, service principals, a client secret for the App unless spike I2 forces one, step-up sign-in, rotating the vault key, and webhooks.
- **Open work, each a spike that blocks merging what depends on it (ADR 0011 rule 5):**
  - I1, GitHub refresh: a device-flow token refreshes without the secret; the answer gives both lifetimes and a new refresh token gets a fresh 6 months; the old tokens are refused right after; the errors separate a refused refresh token from a transient failure (they are assumed not to tell an expired token from a revoked one).
  - I2, many chains: twelve device flows of one account and App all keep refreshing, and new ones don't revoke old ones; revoking under "Authorized GitHub Apps" ends them all. If GitHub caps live tokens, the owner chooses between giving the factory the App's client secret and fewer sign-ins.
  - I3, Copilot with the owner grant: SDK 1.0.34 takes a device-flow user token as a token login, with and without an installation; the signal for a missing entitlement; the lifetime the runtime wants (assumed over an hour) and whether a running session can take a new token (assumed not).
  - I4, `<tenant>.ghe.com`: device flow, refresh and the SDK with an App on a tenant; an Enterprise Managed Users account on github.com; IP allow lists.
  - I5, Entra CAE (with CN2): after revoking the account's sessions, Azure DevOps refuses a token with a claims challenge, and a refresh with the claims answers it.
  - I6, desktop claim: the supervisor authorizes the claim on its channel, and the device flow completes in the desktop window.
- **Follow-ups:** S1 and S12, glossary rows, an amendment entry on ADR 0005 (Wave 3); the migrations above; the spikes above.

## Diagrams

- [S1 · Sign in, claim and grants](../architecture/diagrams/s1-sign-in-claim-and-grants.md) · [S12 · Token lifecycle](../architecture/diagrams/s12-token-lifecycle.md)

## Amendments

- 2026-12-22, implementation note on rule 18: the file-configured identity mode is removed.
  If `FACTORY_IDENTITY_CONFIG_FILE` is set, startup ignores it with one
  `LEGACY_IDENTITY_IGNORED` warning. Migration v56 turns each `legacy_portal_claims` row into
  the portal identity it would have created at sign-in, for the same user, and drops the
  table. An existing portal identity keeps its user. Device flow for `<tenant>.ghe.com` and
  the single owner grant are still proposed.
- 2026-12-17, proposed [ADR 0033](0033-enterprise-repository-connectors.md): linked repository and
  Copilot principals with their own profiles replace the one-App, one-account model in rules 2 and
  4–7. Rule 19 changes too: native desktop sign-in may use PKCE, hosted sign-in may not.
- 2026-12-24, implementation note: rules 1, 8 and 9 describe the code, and so does rule 17 except its
  last sentence: the rebind accepts only the same GitHub account. Rules 10, 11, 14 and 16 do not
  describe it: a token is refreshed only after it expires, and a hosted portal session lasts 8 hours.
- 2026-12-25: Accepted [ADR 0039](0039-the-server-drives-the-desktop-app.md) replaces the limit
  in rule 16 for the desktop app. There, a session lasts until the owner signs out. For hosted
  factories the limit is still proposed.
- 2026-12-25: the design document is retired. Its rules, grant states, margins, custody list,
  platform facts and spikes are folded into the Context, rules 3 to 19 and the Consequences above.

## References

- [Identity and tokens design, as of 25 December 2026](https://github.com/arolariu/software-factory/blob/f3da50ef751043164c1b377038885d484baf1171/docs/superpowers/specs/2026-11-29-identity-and-tokens-design.md), retired; the full text, with the acceptance list and the platform facts' sources, is in git history. Spike CN2 belongs to the connectors work in [ADR 0033](0033-enterprise-repository-connectors.md). · [Glossary](../../GLOSSARY.md)
- [ADR 0004](0004-storage-embedded-sqlite-and-a-separate-vault.md) · [ADR 0005](0005-how-the-parts-connect.md) · [ADR 0030](0030-factory-managed-local-sdk-orchestrator.md) · [ADR 0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) · [ADR 0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) · [ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
