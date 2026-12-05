# Issue 46: show Copilot AI credits in the navigation rail

## Problem

The left navigation rail already ends with the repository and Copilot-account summary, but it does not show the selected account's current AI-credit allowance. The owner therefore has to open Settings or remember the last catalog check to understand whether the account is near its limit.

The existing integration already has the required trust boundary: `src/server/identity/copilot-catalog.ts` starts the pinned Copilot SDK with the selected account's short-lived Copilot grant, reads the catalog and `account.getQuota({})`, validates the SDK payload, and returns a narrow DTO. The portal must reuse that account-scoped catalog path rather than talk to the SDK or create another token path.

There is one important semantic constraint. The current pinned SDK integration reports account quota in request units, and `README.md` explicitly says that request quota is not an AI-credit balance. This plan treats a genuine SDK-reported AI-credit balance and existing premium-request quota as different concepts. The implementation may derive the displayed credit balance only from an explicit SDK credit/balance response. If the pinned SDK does not report one, the rail shows `Credits unavailable`; it must not relabel request counts or invent a balance from model token prices.

## Goals

- Place a compact, read-only credits indicator immediately after the existing repository/account summary in the left navigation rail footer.
- Reuse the existing Copilot account and catalog integration, selected-account rules, token custody and SDK lifecycle.
- Show the true used and limit values beside an accessible progress bar, with clamping only in the visual representation.
- Support loading, unavailable/error, no-account, missing or zero limit, over-limit and unlimited states without changing the existing summary or layout.
- Re-read the balance when the selected/default Copilot account changes and ignore stale responses.
- Cover derivation and UI states with colocated unit and browser-component tests.

## Non-goals

- Buying, editing or administrating credits, subscriptions or limits.
- Adding a second Copilot client, direct browser-to-Copilot access or a parallel account-selection mechanism.
- Polling the SDK aggressively or retaining tokens, raw SDK responses, prompts or transcripts in browser storage.
- Relabeling premium-request quota as AI credits or converting model prices into account-wide spending.
- Changing the wording or position of the existing `x repositories · y Copilot accounts` footer text.

## Approach

The first piece closes the data-contract gap inside the existing identity catalog adapter. It introduces a nullable, validated credits-balance projection in the shared `copilotCatalog` DTO and fills it from an explicit AI-credit balance/quota value exposed by the pinned Copilot SDK account RPC. Existing model and request-quota fields remain distinct. Malformed or missing values become unavailable, while zero, unlimited and over-limit values remain representable. The route continues to be the authenticated, CSRF-protected account catalog operation; no token is returned to the browser.

The second piece adds a small pure web helper and a compact rail component. The helper maps loading, unavailable, finite, zero-limit and unlimited inputs to a display state. It computes a finite percentage, clamps only the progress value to 0–100, and preserves true used/limit text. The component uses a native `progress` element or equivalent ARIA progressbar, a stable-height placeholder, muted fallback copy and the existing color and spacing tokens. Its tests cover every state and the calculation boundaries.

The final piece connects the shell to the selected account. `AppShell` keeps the current default account selection rule (`defaultAccountId`, then the first account), requests the existing account catalog operation on mount and when that selected account changes, aborts or invalidates stale requests, and passes the state to the rail. Account-default changes in Settings notify the shell to refresh; the existing account selection and Settings controls are not redesigned. Browser tests verify account switching, stale-response protection, failure/no-account behavior, narrow rail fit and that the existing footer summary is unchanged.

```mermaid
sequenceDiagram
  participant Settings
  participant Shell as AppShell
  participant Rail
  participant API as Account catalog API
  participant Adapter as Copilot catalog adapter
  participant SDK as Pinned Copilot SDK

  Shell->>Shell: Select default account or first linked account
  Shell->>Rail: credits state = loading
  Shell->>API: POST /api/copilot/accounts/:id/catalog
  API->>Adapter: inspect selected account
  Adapter->>SDK: existing account quota/balance RPC
  SDK-->>Adapter: validated account data
  Adapter-->>API: narrow catalog + credits balance DTO
  API-->>Shell: balance or unavailable
  Shell->>Rail: render progress, true values, or fallback
  Settings->>Shell: refreshSession after default changes
```

## Risks and mitigations

- **The pinned SDK may not expose a genuine AI-credit balance.** The server contract represents balance as nullable, the pure helper has an unavailable state, and implementation must stop rather than infer one from request quota or model rates. The first implementation piece verifies the pinned SDK declarations and records the exact mapping in tests.
- **A catalog request can finish after the account changes.** The shell and existing request-version pattern invalidate account-keyed responses; the server still verifies that the account grant has not rotated before returning catalog data.
- **Balance reads are relatively slow and run a child process.** Fetch only on mount and account change, with no aggressive poll. Reuse the catalog adapter's in-flight coalescing and concurrency cap; optional focus refresh is left out of this issue.
- **The word “credits” could be misleading.** The UI uses the issue's AI-credit label only for an explicitly reported AI-credit balance. Request quota and premium-request cost remain separately named.
- **The rail is only 208 CSS pixels wide.** Use one compact line or two bounded lines, existing muted and monospace styles, `min-inline-size: 0`, wrapping/truncation where appropriate, and a 320-pixel browser assertion.

## Implementation pieces

1. `copilot-balance-contract` defines and validates the selected account's AI-credit balance in the existing catalog response, preserving unlimited, zero, missing and over-limit data.
2. `rail-credits-display` builds the pure display-state helper and accessible, fixed-height rail component with all visual edge states.
3. `rail-credits-integration` loads and invalidates balance requests in the shell, refreshes after default-account changes and verifies the full rail behavior.

```json
{
  "summary": "Reuse the existing selected-account catalog operation to add a validated AI-credit balance DTO, then add a compact accessible rail indicator driven by a pure state helper. Preserve request quota as a separate concept, treat an unreported balance as unavailable, and load only on mount or selected-account changes with stale-response protection.",
  "pieces": [
    {
      "id": "copilot-balance-contract",
      "title": "Expose a validated Copilot AI credits balance",
      "scope": "Extend the shared copilotCatalog response and the existing Copilot SDK catalog inspection with a nullable AI-credit balance sourced only from an explicit SDK account balance/quota field. Preserve the existing model and request-quota fields, account-scoped token checks, in-flight coalescing and concurrency limits. Verify the pinned SDK declaration and map zero, missing, unlimited and over-limit values without inventing credits from request quota or token prices. Add server/schema tests for valid and malformed responses. Leave browser state and rail rendering to later pieces.",
      "acceptanceChecks": [
        "The existing account catalog operation returns an explicitly typed credits balance without exposing raw SDK or token data",
        "Existing request quota is not relabeled or converted into AI credits",
        "Tests cover finite, zero, unlimited, missing, malformed, and over-limit balance values",
        "The existing catalog model and request-quota behavior remains compatible"
      ],
      "dependsOn": []
    },
    {
      "id": "rail-credits-display",
      "title": "Build the accessible rail credits display",
      "scope": "Add a small pure TypeScript helper for the rail's credits display state and a compact Svelte section that belongs immediately below the existing rail footer summary. Render a stable loading placeholder, muted unavailable/no-account fallback, unlimited text, or a true-value label beside a native or ARIA progressbar. Clamp only the visual percentage to 0-100, use existing rail theme tokens, and add colocated unit/component tests. Do not fetch data or select an account in this piece.",
      "acceptanceChecks": [
        "The helper is pure and unit tested for percentage calculation, clamping, zero/missing limit, unlimited, and unavailable states",
        "Finite usage exposes role progressbar with a label and correct min, current, and max semantics",
        "Over-limit usage shows the true text values while the visual bar stops at 100 percent",
        "Loading and fallback states reserve space, fit the 208px rail, and use existing theme styles"
      ],
      "dependsOn": []
    },
    {
      "id": "rail-credits-integration",
      "title": "Load credits for the selected Copilot account",
      "scope": "Wire the rail credits component into AppShell using the existing account list and account catalog operation. Select the default account with the existing first-account fallback, fetch on mount and selected-account changes, cancel or version stale requests, and keep loading/error/no-account states local to the rail. Notify shell state after Settings changes the default account without changing the selection UI itself. Add AppShell browser tests for initial load, switching accounts, failures, stale responses, narrow layout and unchanged footer wording, then run the repository check, test and build commands.",
      "acceptanceChecks": [
        "The credits section appears directly below the unchanged repository and Copilot-account summary",
        "Changing the default account causes the rail to show that account's latest balance",
        "Late responses for a previous account never replace the current account's display",
        "No account, SDK error, and unreported balance show a muted fallback without console errors or rail breakage",
        "Existing tests plus TypeScript, Svelte, Vitest and production build checks pass"
      ],
      "dependsOn": [
        "copilot-balance-contract",
        "rail-credits-display"
      ]
    }
  ]
}
```
