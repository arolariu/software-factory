# Make Mermaid preview rendering deterministic

## Problem

The portal renders Mermaid fences in `MermaidDiagram.svelte`. It lazy-loads
the pinned Mermaid 11.17.2 singleton, starts an asynchronous `mermaid.render`
call for every source effect, and assigns each call a different element id.
The component already discards results after its effect is cleaned up, but it
does not prevent active `render` calls from overlapping. Multiple diagrams on
one page and rapid source updates can therefore enter Mermaid's shared parser
and diagram state at the same time. That explains why a valid diagram can fail
only sometimes.

The catch block also throws away the rejected value and changes only a boolean.
The resulting `Diagram could not be rendered — showing source.` text has no
parse message or line, and the original error is not logged. The fallback works
for an individual failure, but it does not help the owner correct a genuine
syntax error.

### Root cause for the attached examples

The three diagrams attached to issue #86 are documented in the issue and will
be copied into browser-test fixtures. They cover respectively:

1. the nested review-remediation `alt` sequence;
2. the issue-enhancement `loop` and `alt` sequence; and
3. the stop-and-cleanup nested `alt` sequence.

All three use syntax supported by Mermaid 11.17.2, including `sequenceDiagram`,
participants or actors, aliases, messages, loops and nested alternatives. None
has a diagram-specific syntax defect. They share one intermittent root cause:
concurrent calls into Mermaid's stateful renderer. The separately confirmed
diagnostic defect is the generic catch path, which occurs for any real Mermaid
rejection but conceals its useful message.

The implementation pull-request description will record this analysis again
with the final evidence: all three examples are valid, their intermittent
failure is the render overlap, and the generic text is caused by the discarded
error.

## Goals

- Render every attached diagram reliably when its source is valid.
- Serialize Mermaid access so one component cannot overlap another component's
  render or an earlier source edit's render.
- Keep unique render ids and ignore a result or error if its source is no
  longer current.
- Show Mermaid's normalized error message, including an available line, rather
  than the generic message.
- Log the underlying render error to the console for diagnosis.
- Recover after an invalid source is corrected, including after a rejected
  render.
- Add browser regressions for all three attached examples, rapid source edits,
  repeated renders and invalid-then-valid recovery.

## Non-goals

- Changing the diagram preview controls, layout, zoom behavior or source-copy
  behavior.
- Adding diagram types or changing how Markdown Mermaid fences are detected.
- Upgrading Mermaid unless the reproduction proves that the pinned version
  lacks syntax used by a required example.
- Replacing the strict Mermaid security configuration or relaxing SVG
  sanitization.
- Redesigning Markdown rendering or adding a general asynchronous-render
  framework.

## Approach

Keep the fix in the frontend Mermaid integration. A module-level render queue
will be the single gate around `mermaid.render`. A request waits behind the
previous request even when a different `MermaidDiagram` instance submitted it.
The queue must continue after rejection, so one invalid diagram cannot poison
later renders.

Each render still receives an id made from the existing monotonic sequence.
Each component effect captures that id and its current source, and its cleanup
continues to mark that invocation stale. Joining the queue does not bypass
staleness: a queued result is ignored when a newer source effect has replaced
it, and a stale failure never changes the visible state.

The component will preserve the current loading, successful SVG and source
views, but replace the boolean-only error state with a readable diagnostic
derived from the unknown rejection. The formatter should use Mermaid's own
`Error.message`, string rejection or another safe object string representation,
and retain the line from Mermaid's parse detail when present. The diagnostic
is rendered as text so it remains escaped. The underlying value is passed to
`console.error` before deciding whether the effect is still current.

Starting another source effect resets its previous diagnostic and SVG. A
successful render after a failure restores the normal diagram controls. A
failed queue entry remains isolated, so correcting the same source can render
without remounting the preview.

Tests will exercise the component with real Mermaid in the existing Vitest
browser configuration. The exact issue examples will live as test fixtures,
then focused tests will:

- mount the three examples together and wait for all to become rendered SVGs;
- force overlapping or rapidly updated renders and make older promises
  complete after newer ones;
- reject once with a Mermaid-like parse error and verify the specific message
  and line are visible, the original value is logged, and controls are not
  stranded;
- update the invalid source to valid Mermaid and verify recovery on the same
  component.

```mermaid
sequenceDiagram
  participant First as Earlier preview
  participant Gate as Mermaid render queue
  participant Mermaid as Mermaid singleton
  participant Latest as Current preview

  First->>Gate: Render source and unique id
  Latest->>Gate: Render newer source and unique id
  Gate->>Mermaid: Run one render at a time
  Mermaid-->>Gate: SVG or detailed parse error
  Gate-->>First: Stale completion is ignored
  Gate->>Mermaid: Run next render after success or failure
  Mermaid-->>Gate: SVG for current source
  Gate-->>Latest: Rendered and sanitized SVG
```

## Risks and mitigations

- **Mermaid's singleton may change state between asynchronous calls.**
  Serializing every render through one module-level queue removes overlap
  without changing the installed dependency or its initialization.
- **Serial rendering can delay diagrams farther down the page.** Diagram
  renders are already asynchronous and show the existing loading state; the
  queue provides bounded ordering and avoids correctness failures. Stale
  updates remain harmless and do not replace the latest diagram.
- **A rejected promise could stop the queue.** The tail always schedules the
  next operation from both fulfillment and rejection paths.
- **A parse message could contain attacker-controlled markup.** Svelte renders
  the diagnostic as text, while the SVG continues through the existing strict
  Mermaid configuration and DOMPurify sanitizer.
- **Mermaid can reject with a non-`Error` value.** A narrow normalizer handles
  strings and common `Error` values, with a non-generic fallback only for
  values that genuinely provide no diagnostic.
- **Tests that only use real diagrams may not force the race.** One test uses
  controlled deferred promises around the existing render spy to prove ordering
  and stale-result behavior independently of machine speed.

## Verification strategy

The implementers will run the narrow browser test file first with the pinned
Node 24 environment, then the frontend type check/build and existing frontend
test suite. Verification will include exact examples, concurrent mounts,
rapid source edits, repeated renders, parse-error detail, console logging,
invalid-to-valid recovery, and confirmation that a failed entry does not
block a later one. Coverage remains at the repository's configured 95%
thresholds.

## Pieces

```json
{
  "summary": "Serialize all Mermaid render calls, retain unique/stale-result guards, and surface safe detailed diagnostics. Then lock the behavior with browser regressions using the three issue examples plus concurrency and recovery cases.",
  "pieces": [
    {
      "id": "serialize-rendering",
      "title": "Make Mermaid rendering ordered and diagnosable",
      "scope": "Change only the Mermaid diagram frontend integration: queue render calls through the Mermaid singleton, continue the queue after rejection, keep unique ids and stale invocation guards, normalize and display actionable render errors as escaped text, log the underlying rejection, and recover on later source updates. Leave Markdown splitting, controls and Mermaid version unchanged.",
      "acceptanceChecks": [
        "Two or more Mermaid previews never call mermaid.render concurrently",
        "A rejected render does not stop a later queued render",
        "A Mermaid parse rejection shows its specific message and line when available and is logged to the console",
        "A stale success or failure cannot replace the state for a newer source"
      ],
      "dependsOn": []
    },
    {
      "id": "cover-mermaid-regressions",
      "title": "Cover attached diagrams and render recovery",
      "scope": "Extend the existing Mermaid browser tests with fixtures for all three issue #86 sequence diagrams and focused cases for repeated/concurrent renders, rapid edits, actionable invalid syntax, and invalid-then-valid recovery. Do not add production UI behavior or new test tooling.",
      "acceptanceChecks": [
        "Each of the three attached examples renders successfully",
        "Rapid repeated source edits finish with the latest valid SVG",
        "A syntax error shows actionable detail rather than only generic fallback text",
        "Correcting an invalid source renders successfully without remounting",
        "Existing frontend browser tests, type checks and build pass"
      ],
      "dependsOn": [
        "serialize-rendering"
      ]
    }
  ]
}
```
