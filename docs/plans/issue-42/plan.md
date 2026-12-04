# Issue #42: Triage open GitHub issues from the list

## Problem

The Issues page can list, inspect, filter, create, and start work from issues, but an owner must leave the factory to change an open issue's workflow status or close it. The existing backend has read-only repository providers and a deliberately unavailable close seam; the frontend also lacks per-row action, confirmation, pending, and rollback states.

## Goals

- Give every actionable open GitHub issue the grouped **Status** actions `backlog`, `todo`, and `in-review`, plus **Close** actions `done`, `not planned`, `duplicate`, and `duplicate of #`.
- Keep active status values open and mutually exclusive, with the current value visible on the row.
- Close with GitHub's matching reason and remove the row; add and validate the reference comment for duplicate-of.
- Make every operation owner-initiated, server-authorized, CSRF-protected, permission-aware, idempotent, and recoverable.
- Prevent duplicate submission, confirm closures, support keyboard operation, and restore prior state with a clear error after failure.
- Add focused unit, route/integration, provider, and browser tests.
- Document why labels, rather than GitHub Projects, represent active workflow state.

## Non-goals

- Bulk actions, reopening, editing title/body/assignees/other labels, or changing closed-issue views.
- Adding generic project discovery, project-field mutation, or GitHub Projects permissions.
- Enabling these GitHub-specific actions for Azure DevOps.
- Refactoring the repository connector architecture, run engine, or task launch flow beyond the small issue-action seam required here.
- Starting a closure automatically or retrying an uncertain external write without reconciliation.

## Existing boundaries

- `src/web/work/IssuesPage.svelte` owns cross-repository issue loading, filtering, inline details, and creation.
- `src/server/repositories/sync.ts` stores the authoritative last-known issue snapshot in `repository_rows`.
- `src/server/repositories/github.ts` maps GitHub issues through the shared REST/provider machinery.
- `src/server/http/routes.ts` already has the authenticated/CSRF command path and an unavailable close route.
- `src/shared/api/schemas.ts` is the wire contract shared by server and Svelte.
- The repository has no GitHub Projects integration, so labels are the existing compatible representation; see the accompanying [ADR](adr.md).

## Approach

Add one thin, typed issue-action contract rather than teaching the page about individual GitHub endpoints. The shared module maps the seven user choices to the three status labels and native close reasons and validates the duplicate reference shape. The server revalidates all input, the connection generation, the observed row revision, and effective write permission; it then reserves a repository-owned effect before the provider write.

For status actions, the connector ensures the reserved labels exist and sends the final complete label set in one issue update, removing the other two status labels while preserving unrelated labels. For close actions, it sends the corresponding GitHub close reason. Duplicate-of first proves the target is a different issue in the same repository, then records a neutralized `Duplicate of #N` comment and closes as `duplicate`; the effect can reconcile either successful portion after an uncertain response.

The API returns the updated `IssueRow` or typed problem. The server invalidates or patches its issue snapshot, and the page applies an optimistic/pending update. A successful status action updates the status chip in place; a successful close removes the row. Failures restore the previous row and display the server's safe reason. The row never treats its local permission hint as authorization, and the page never retries an uncertain mutation automatically.

### Request flow

```mermaid
flowchart LR
  Owner["Owner selects a row action"] --> UI["IssuesPage<br/>pending + confirmation"]
  UI -->|"CSRF + request id<br/>action + expected revision"| API["Fastify issue-action route"]
  API --> Access["Connection access<br/>effective issues:write check"]
  API --> Map["Shared action mapping<br/>and duplicate validation"]
  Map --> Effect["Repository-owned effect<br/>reserve / confirm / reconcile"]
  Effect --> GH["GitHub repository connector"]
  GH -->|"ensure labels / replace set"| GitHub["GitHub Issues API"]
  GH -->|"close reason / comment"| GitHub
  GH --> Effect
  Effect --> Cache["Issue snapshot patch or invalidation"]
  Cache --> UI
  GitHub -. labels: status backlog/todo/in-review .-> Cache
```

### Accessibility and feedback

The row action is a native button with an `aria-label` that includes the issue number and title, and the grouped popup is keyboard operable. The duplicate-of reference dialog names both the source issue and the numeric field, places focus in the field, traps/restores focus as appropriate, associates validation errors with the input, and closes on Cancel/Escape without submitting. Close choices require a second confirmation. The page disables every action for that row while an action is pending.

Error copy must distinguish validation, permission, not found, stale revision, rate limit, and generic provider/network failure. It must not expose upstream response bodies or tokens. A server failure leaves the issue state unchanged in the UI; the owner can refresh or deliberately retry.

## Persistence and permission boundaries

No separate issue-status table is needed: labels remain authoritative and the existing issue snapshot carries the derived status and action capability. Add a small repository-owned effect table because the current operation infrastructure cannot reserve this cross-request UI action without run or task coupling. The migration follows ADR 0021's timestamped, forward-only convention, and the implementation updates `docs/architecture/data-model.md` as part of the same piece.

The capability shown to the UI is derived during verified GitHub reads from the effective installation/repository access, not from a successful prior request. The server checks it again before a write. Absence of `issues: write` disables or hides the control with an explanation; a stale hint never authorizes a mutation. Azure DevOps returns an unavailable capability rather than pretending the GitHub action mapping applies.

## Risks and mitigations

- **Label races:** another client may edit labels between the read and replacement. Mitigation: compare the expected issue revision before writing, preserve the fresh non-status label set, and let a changed revision fail with a clear refresh instruction.
- **Missing labels:** the status labels may not exist. Mitigation: idempotently ensure the reserved labels before assigning one, and do not create a local-only status if creation fails.
- **Partial duplicate-of failure:** the comment or close may succeed before a timeout. Mitigation: reserve an effect with a reconciliation marker, inspect the issue/comment/close state, and never blind-retry.
- **Unknown or denied permission:** cached hints can become stale. Mitigation: recheck server-side and map GitHub 403/404/422 and rate-limit responses to safe, actionable problem codes.
- **Unexpected multiple status labels:** old or external clients can violate exclusivity. Mitigation: derive no false current winner, expose the conflict through the row capability, and make the next selected status replace all reserved labels.
- **Azure DevOps ambiguity:** the list is cross-platform. Mitigation: drive visibility from connector capability metadata; never show a GitHub-only close reason as supported on Azure DevOps.
- **Accidental closure:** a selected close option is destructive. Mitigation: confirmation, explicit pending state, and no keyboard shortcut that submits on menu selection alone.

## Verification

Each implementation piece owns its focused tests. The final verification includes:

```text
npm test -- <targeted test files>
npm run check
```

Targeted browser coverage must exercise menu ordering, keyboard labels, confirmation/cancel, duplicate validation, pending disablement, status update, row removal, and rollback. Provider and route coverage must verify label creation/preservation, mutual exclusivity, exact close reasons, permission failures, stale revisions, rate limits, and duplicate lookup/self/existence checks. The existing suite and 95% coverage thresholds must remain green before the plan is approved as complete.

## Pieces

The implementation is split into dependency-ordered, independently reviewable units in the same draft pull request.

```json
{
  "summary": "Add a tested, capability-aware GitHub issue triage command first, including label-based active status, native close reasons, duplicate validation, and recoverable effects. Then expose it through the authenticated API and add an accessible row-level Svelte control with confirmation, pending, rollback, and refresh behavior. Azure DevOps remains capability-unavailable for these GitHub-specific actions.",
  "pieces": [
    {
      "id": "issue-action-contract",
      "title": "Define the issue action contract and mappings",
      "scope": "Extend the shared issue wire model with a derived workflow status and action capability. Add one typed mapping/validation module for the seven choices, reserved status labels, close reasons, and positive duplicate reference syntax. Update adjacent schema and unit tests; do not yet call GitHub or render controls.",
      "acceptanceChecks": [
        "The contract exposes backlog, todo, in-review, completed, not_planned, duplicate, and duplicate-of without leaking provider request shapes into the UI",
        "Unit tests prove the three status labels are mutually exclusive and each close choice maps to the exact GitHub close reason",
        "Duplicate input rejects empty, non-numeric, zero, negative, unsafe-integer, and self references",
        "Issue rows distinguish a current status, an invalid/conflicting reserved-label set, and no selected status"
      ],
      "dependsOn": []
    },
    {
      "id": "github-issue-effects",
      "title": "Implement recoverable GitHub issue effects",
      "scope": "In the repositories module, add the durable action-effect seam and GitHub provider operations for effective issue-write capability, label creation/preservation/replacement, close reasons, same-repository duplicate lookup, neutralized duplicate comment creation, and reconciliation. Keep GitHub-specific behavior behind provider capabilities; update the data model only for the repository-owned effect record. Add provider, persistence, and mapping integration tests.",
      "acceptanceChecks": [
        "A status action preserves unrelated labels, removes the other two reserved labels, keeps the issue open, and is idempotent by request id",
        "Close actions send completed, not_planned, and duplicate exactly; a duplicate-of action also creates exactly one `Duplicate of #N` comment",
        "The server rejects a missing target, pull-request target, cross-repository reference, self-reference, missing write permission, or stale revision",
        "Rate limit, timeout, and 403/404/422 responses become safe errors; uncertain outcomes are reconciled without blind replay",
        "The effect owner and migration are documented in docs/architecture/data-model.md"
      ],
      "dependsOn": [
        "issue-action-contract"
      ]
    },
    {
      "id": "issue-action-api",
      "title": "Expose authenticated issue action API",
      "scope": "Connect the repository effect service to a typed, CSRF-protected route and portal module, including owner/session/connection checks, effective capability checks, request-id idempotency, expected revision validation, and safe problem mapping. Patch or invalidate the affected snapshot after confirmation, leaving unrelated sync and task routes unchanged. Add route and portal integration tests.",
      "acceptanceChecks": [
        "A signed-in owner can submit each of the seven actions only through the authenticated CSRF-protected endpoint",
        "The endpoint refuses an unauthorized, unverified, removed, non-GitHub, read-only, or stale connection/action without calling GitHub",
        "A confirmed status response contains the updated row; a confirmed close response can be used to remove it from the open snapshot",
        "Route tests cover validation, permission denial, provider errors, rate limits, and idempotent repeated requests"
      ],
      "dependsOn": [
        "github-issue-effects"
      ]
    },
    {
      "id": "issue-action-ui",
      "title": "Add accessible row issue triage controls",
      "scope": "Add an action control to each actionable open row in IssuesPage, with Status and Close groups, current status indication, effective-capability explanation, close confirmation, duplicate-of dialog, client validation, pending disablement, optimistic update/rollback, success/error feedback, and row removal. Keep the control off unsupported providers/capabilities and add focused Vitest browser tests plus only directly related UI styling and behavior documentation.",
      "acceptanceChecks": [
        "Every open GitHub row with write capability exposes all seven choices in the required Status and Close groups",
        "Status success updates the row in place; close success removes it; failure restores the prior row and announces a clear error",
        "Duplicate-of supports keyboard focus, labels, invalid/self/missing input errors, cancellation, and confirmation without double submission",
        "Close choices require confirmation and all row actions are disabled while one request for that row is pending",
        "Rows without effective write access and Azure DevOps rows cannot trigger an action and show an explanation",
        "Vitest browser tests and the existing issue-page tests pass, with 95% coverage maintained"
      ],
      "dependsOn": [
        "issue-action-api"
      ]
    }
  ]
}
```
