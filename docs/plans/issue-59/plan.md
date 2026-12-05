# Add an estimated USD tooltip to weekly AI credits

## Problem

The portal's top bar shows the measured `x credits this week` value as a link to Insights, but it gives the owner no immediately understandable monetary equivalent. GitHub's official Copilot model and pricing documentation confirms that 1 AI credit equals $0.01 USD, so the current owner assumption is correct.

The change must remain a presentation concern. It must not alter credit retrieval, accounting, or the existing link text, and it must not turn an estimate for measured usage into an invoice or a new billing report.

## Goals

- Show the estimated USD value on hover and keyboard focus for the existing weekly AI credits link.
- Use one named conversion constant for the documented rate of 0.01 USD per AI credit.
- Format normal values to two decimal places, zero as `$0.00`, and non-zero values below one cent as `< $0.01`.
- Label the value as an estimate and include the rate, for example `≈ $0.46 USD (1 credit = $0.01)`.
- Expose the same tooltip text to screen readers and omit it while measured credit data is absent or not finite.
- Cover the pure conversion/formatting logic and the added tooltip states with focused tests.

## Non-goals

- Change how AI credits are fetched, aggregated, rounded for the link, or persisted.
- Add another usage metric, billing page, allowance calculation, budget, tax treatment, or historical cost report.
- Add currencies, localization, currency selection, or a billing dependency.
- Claim that the estimate is an amount charged. Included allowances and account billing context can make measured usage and a paid amount differ.
- Change the existing weekly label or its Insights navigation target.

## Approach

Add one small pure helper alongside the existing frontend usage-formatting helpers. It owns `USD_PER_AI_CREDIT` and converts a nullable or non-finite measured-credit value into a ready-to-display estimate or `null`. It formats $0.00 for zero, `< $0.01` for a positive amount below one cent, and ordinary USD with exactly two fraction digits. The helper is deliberately separate from `formatCreditsCompact`: the weekly label must retain its existing representation, including the `≥` marker for incomplete measurements, while the tooltip estimates only the measured portion.

Extend `AppShell.svelte` around the existing weekly credits link. The link remains the single interactive target and is already keyboard focusable. Add tooltip content to it only when the helper returns a value, connect it with `aria-describedby`, and style the tooltip with the portal's existing design tokens. Hover and focus use the same visible state; the tooltip has `role="tooltip"` for assistive technology. No tooltip library or new dependency is needed because the repository has no reusable tooltip component, and its established overlay style is native semantic markup plus local portal styles.

Keep missing and loading states neutral: no weekly cost tooltip is exposed when `runsSummary` is absent, `measured` is `null`, or the number is otherwise unusable. Tests cover helper edge cases and the AppShell browser behavior without changing the credit data path.

```mermaid
flowchart LR
  A[Measured weekly AI credits] --> B[estimateCreditsUsd]
  B -->|finite measured value| C[USD estimate text]
  B -->|missing or invalid| D[No cost tooltip]
  C --> E[Weekly credits link]
  E -->|hover or focus| F[Visible role=tooltip]
  E -->|aria-describedby| G[Screen reader description]
```

## Risks and controls

- **The estimate may be mistaken for a charge.** Prefix it with `≈` and the word `estimated` or an equivalent explicit estimate label; explain the fixed conversion rate in the tooltip.
- **Incomplete reporting may understate the weekly total.** Preserve the existing `≥` display and base the estimate only on `measured`; do not infer values for unmeasured sessions.
- **Custom tooltip positioning may be clipped or distract on small screens.** Keep the tooltip text short, anchor it to the existing top-bar link, and use the existing portal tokens and responsive shell layout rather than a dependency or a new billing control.
- **Formatting at floating-point boundaries may be misleading.** Define and test zero, fractional, normal, and sub-cent values; reject non-finite or missing inputs so `NaN` and `undefined` cannot be rendered.

## Verification

The implementing pieces run focused Vitest browser tests for the formatter and `AppShell`, followed by `npm run check` and the existing test/coverage commands. The complete PR must preserve the existing 95% coverage thresholds and leave Svelte, TypeScript, and browser tests clean.

## Pieces

Implementation is split into two dependent pieces so conversion behavior is reviewed before the UI consumes it.

```json
{
  "summary": "Verified that GitHub documents 1 AI credit as $0.01 USD. Add a pure, defensive USD estimate formatter first, then attach its estimate to the existing weekly credits link with one accessible, dependency-free tooltip while preserving the current label and data flow.",
  "pieces": [
    {
      "id": "format-credit-estimate",
      "title": "Add weekly credit USD estimate formatting",
      "scope": "Add a small pure frontend helper and focused unit tests beside the existing usage-formatting code. The helper owns the single USD_PER_AI_CREDIT constant (0.01), accepts missing or invalid values defensively, and formats zero, fractional, normal, and sub-cent estimates for later UI use. Do not change APIs, credit fetching, persistence, or the existing compact credit label.",
      "acceptanceChecks": [
        "There is exactly one named USD-per-AI-credit constant and its value is 0.01 as confirmed by the cited GitHub documentation",
        "The helper formats 0 as $0.00, ordinary values to exactly two USD decimals, and a positive result below $0.01 as < $0.01",
        "Unit tests include zero, fractional credit values, a sub-cent result, and missing or invalid input",
        "Missing or invalid input returns no display value and never produces NaN or undefined text"
      ],
      "dependsOn": []
    },
    {
      "id": "add-credit-tooltip",
      "title": "Expose the estimate in an accessible weekly credits tooltip",
      "scope": "Use the formatter in AppShell.svelte on the existing weekly credits link. Show the estimate on both hover and keyboard focus, expose it through aria-describedby and role=tooltip, state that it is an estimate and the conversion rate, use existing portal styles, and show no tooltip for unavailable measured credit data. Extend AppShell browser tests for visible/focused content and neutral missing-data behavior without changing navigation or weekly credit fetching.",
      "acceptanceChecks": [
        "Hovering or focusing the unchanged credits-this-week link shows text in the form ≈ $X.XX USD (1 credit = $0.01)",
        "The tooltip is associated with the link through aria-describedby and has role=tooltip for assistive technology",
        "The weekly link still navigates to Insights and keeps its existing visible credit label",
        "No tooltip value containing NaN or undefined appears when credits are missing or loading",
        "Focused AppShell and formatter tests pass along with npm run check and the existing coverage thresholds"
      ],
      "dependsOn": [
        "format-credit-estimate"
      ]
    }
  ]
}
```
