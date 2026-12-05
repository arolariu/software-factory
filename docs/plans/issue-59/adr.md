---
status: proposed
date: 2026-12-04
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Treat weekly AI-credit USD conversion as an accessible frontend estimate

Software Factory converts only the measured weekly AI-credit count in the portal and labels the result as an estimate. The conversion rate and all USD formatting live in one pure frontend helper, while the existing weekly-credits link gains a tooltip that works on hover and keyboard focus and is connected to assistive technology.

## Context

`AppShell.svelte` already fetches a seven-day `runsOverview` and renders the weekly credits value as an Insights link. The visible value uses `formatCreditsCompact`, which preserves incomplete reporting with a `≥` marker; changing that data flow or label is outside this issue.

The issue asks whether 1 AI credit equals $0.01 USD. GitHub's official `Models and pricing for GitHub Copilot` documentation states that token-priced Copilot usage is converted into AI credits at `1 AI credit = $0.01 USD`. Checked on 2026-12-04, the owner's expected rate is correct.

The frontend has no tooltip library or shared tooltip component. It uses semantic controls, browser `title` text for some secondary hints, and `aria-describedby` elsewhere for accessible descriptions. This tooltip needs stronger keyboard and screen-reader behavior than `title` alone, so it requires explicit semantic markup without adding a dependency.

## Decision

1. A single frontend constant named `USD_PER_AI_CREDIT` MUST hold the documented value `0.01`.
2. Conversion and formatting MUST be pure and colocated with frontend usage-formatting helpers, with focused unit tests for zero, fractional, sub-cent, missing, and invalid values.
3. Missing, `null`, non-finite, or loading credit values MUST produce no cost tooltip; they MUST NOT produce `NaN`, `undefined`, or a fabricated zero-dollar estimate.
4. The tooltip MUST call the USD value an estimate and state the rate. The existing visible credit label remains unchanged.
5. The existing weekly-credits link MUST be the hover and focus trigger. Its tooltip content MUST have `role="tooltip"` and be referenced by `aria-describedby`; the interaction MUST not require a second control.
6. The implementation SHOULD use local Svelte markup and existing portal CSS tokens. It MUST NOT add a tooltip or currency dependency.
7. The estimate MUST apply only to measured credits. It MUST NOT change how credits are fetched, counted, rounded for the weekly label, or represented as complete when sessions have not reported.

## Considered alternatives

- **Native `title` only.** This matches some existing incidental hints, but it is inconsistent on keyboard focus and touch and does not reliably provide the required screen-reader relationship. Not chosen.
- **Add a tooltip dependency.** No dependency is warranted for one short description, and the issue explicitly asks to reuse project conventions. Not chosen.
- **Show the estimate as permanent inline text.** It is always visible, but changes the established compact top-bar label and can add mobile layout pressure. Not chosen.
- **Fetch authoritative billing totals from GitHub.** That changes the credit-data scope, can differ by allowance and billing context, and is explicitly out of scope. Not chosen.
- **Use per-interaction model pricing.** The portal presents aggregate AI credits, and GitHub supplies a direct credit-to-USD rate for this conversion. Repricing individual token traces would also require data the weekly summary does not carry. Not chosen.

## Consequences

- **Good:** The owner can interpret weekly AI-credit usage without leaving the current shell, and the displayed conversion has one reviewable source of truth.
- **Good:** Hover, keyboard focus, and screen readers receive the same content, with no new dependency.
- **Good:** Defensive formatting keeps loading and unmeasured states from rendering invalid currency.
- **Cost:** A local tooltip treatment adds a small amount of AppShell markup and CSS because there is no shared tooltip component to reuse.
- **Cost:** The dollar value is an estimate from aggregate measured credits, not an invoice, allowance deduction statement, or guarantee of billed overage.
- **Follow-ups:** Issue #59 implementation should recheck the cited GitHub page if billing terminology changes, and the PR description should record that the documented rate was verified rather than corrected.

## References

- [Models and pricing for GitHub Copilot](https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing), checked 2026-12-04.
- `src/web/AppShell.svelte`: weekly credits label and Insights link.
- `src/web/runs/control-room-client.ts`: existing compact credit presentation.
- `src/web/format/units.ts`: existing AI-credit formatting helpers.
- [ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md): Svelte static frontend on the factory origin.
