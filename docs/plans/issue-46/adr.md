---
status: proposed
date: 2026-12-04
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Read Copilot AI-credit balance through the existing account catalog boundary

Software Factory reuses the authenticated Copilot catalog operation to obtain the selected account's explicit SDK-reported AI-credit balance. The portal receives only a narrow validated DTO, never a token or raw SDK payload. Existing request quota remains a separate request-count concept, and a balance that the SDK does not report becomes unavailable rather than an inferred number.

## Context

Issue 46 asks the left navigation rail to show credits used versus limit for the selected Copilot account. The shell already loads `/api/copilot/accounts`, and `AppShell` and `AccountMenu` select `defaultAccountId` with a first-linked-account fallback.

The existing identity path owns the Copilot grant and SDK lifecycle. `POST /api/copilot/accounts/:id/catalog` resolves the requester and account, verifies CSRF, reads the account-specific token, starts the pinned Copilot runtime, validates its response and rechecks the token before returning data. The catalog DTO already distinguishes models and account request quota. `src/server/identity/copilot-catalog.ts` validates `account.getQuota({})`, and the documentation says its `chat`, `completions` and `premium_interactions` values are request counts, not an AI-credit balance.

The frontend is a Svelte 5 SPA served from the Factory origin. Accepted ADR 0002 requires browser calls to stay on that origin and shared TypeBox wire schemas to own the API contract. Accepted ADR 0003 says only the server holds tokens and talks to the Copilot SDK. The selected-account change occurs through Settings, so the shell needs a refresh signal after that owner action; it does not need a new account selector or a push channel.

## Decision

1. The existing account catalog operation MUST remain the only path from the portal to Copilot balance data. The balance read MUST use the account-specific grant and SDK lifecycle already owned by the identity module.
2. The shared catalog DTO MUST add a nullable, validated AI-credit balance projection. It MUST preserve the distinction between missing data, zero limit, finite limit, unlimited entitlement and usage above the limit.
3. An AI-credit balance MUST come from an explicit SDK balance or AI-credit allowance field. The implementation MUST NOT relabel `premium_interactions` request quota, sum model usage samples, or convert token-price rates into an account balance.
4. If the pinned SDK does not expose an explicit AI-credit balance, the server MUST report the balance as unavailable and the rail MUST render its muted fallback. A dependency change to obtain balance data is outside this issue unless a separately reviewed, exactly pinned SDK update proves the method and its shape.
5. The browser MUST request the catalog on shell mount and whenever the selected Copilot account changes. It MUST version or abort account-keyed requests so an older account cannot replace newer state. It MUST NOT poll continuously for this feature.
6. The rail display MUST keep the existing repository/account summary intact and add a stable-height credits section immediately below it. A finite visual percentage MUST be clamped to 0–100 while the text continues to show true `used / limit` values.
7. The progress indicator MUST use a native progress element or equivalent labeled ARIA progressbar. Unlimited or unavailable states MUST use text instead of a misleading bar.
8. Tokens, raw SDK data, prompts and transcripts MUST NOT enter the DTO, browser storage, logs or tests.

## Considered options

- **Reuse the existing account catalog operation and add a typed balance projection.** Chosen. It preserves authentication, grant ownership, SDK cleanup, request coalescing and the current same-origin frontend contract.
- **Create a browser or server balance client that calls the Copilot API separately.** Rejected. It duplicates SDK lifecycle and account token handling, and it violates the repository's established ownership boundary.
- **Display the existing `premium_interactions` request quota as AI credits.** Rejected. The repository explicitly defines the quota as requests; presenting those numbers as credits would be materially false.
- **Compute account balance from model token prices and observed session usage.** Rejected. Prices are rates, not charges, and the Factory's usage observations are incomplete rather than an authoritative account ledger.
- **Poll the catalog every few seconds.** Rejected. A child SDK runtime and token-scoped catalog read are too expensive for a footer indicator, and issue 46 does not require realtime balance updates.

## Consequences

- **Good:** the owner sees the selected account's balance in the persistent rail without a new authentication or SDK path.
- **Good:** unavailable, unlimited, zero and over-limit states remain honest and can be tested independently of the SDK process.
- **Good:** account rotation and grant refresh keep using the existing token-freshness checks.
- **Cost:** the pinned SDK may not currently expose a usable balance, in which case the feature safely remains in its documented unavailable state until a separately justified SDK update.
- **Cost:** opening the shell can start one catalog request for the selected account; the existing catalog coalescing and concurrency limits contain duplicate work.
- **Follow-up:** implementation pieces for issue 46 update the shared schema/server adapter, rail helper/component and shell integration in dependency order. No database, migration or new external dependency is needed.

## Diagrams

```mermaid
flowchart LR
  Rail["Rail credits component"] -->|"display state"| Shell["AppShell"]
  Shell -->|"POST selected account catalog"| API["Factory account catalog route"]
  API -->|"account-scoped grant"| Identity["Identity catalog adapter"]
  Identity -->|"explicit balance/quota RPC"| SDK["Pinned Copilot SDK"]
  Identity -->|"validated balance DTO"| API
  API -->|"no token or raw payload"| Shell
```

## Amendments

- 2026-12-04: Initial plan decision for issue 46.
- 2026-12-05: Verified against `@github/copilot-sdk@1.0.34` that token-based-billing accounts explicitly set `tokenBasedBilling: true` on `account.getQuota({}).quotaSnapshots.premium_interactions` and expose `copilotUser.token_based_billing` and `quota_reset_date_utc` via `account.getCurrentAuth()`. `inspectCatalog` now maps token-based-billing `premium_interactions` to `credits` (omitting it from request-only `quota`) while keeping request-only accounts in `quota` with `credits: null`.

## References

- Issue 46: “Show Copilot AI credits usage progress bar in left navigation rail footer.”
- Accepted [ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md).
- Accepted [ADR 0003](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md).
- Proposed [ADR 0013](../../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md).
- `src/server/identity/copilot-catalog.ts`, `src/server/http/routes.ts`, `src/shared/api/schemas.ts`, `src/web/AppShell.svelte` and `src/web/shell/Rail.svelte`.
- [Threat model](../../architecture/threat-model.md), including B1.7 and the grant-custody rules.
