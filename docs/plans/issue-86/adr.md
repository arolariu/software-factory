---
status: proposed
date: 2026-12-06
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Serialize Mermaid rendering and preserve diagnostic failures

The portal treats Mermaid as a stateful singleton renderer. Calls from
different previews and from successive source effects are admitted through one
module-level queue, while each preview keeps a unique render id and ignores
results for obsolete effects. Mermaid rejections are logged and rendered as
escaped, actionable diagnostics instead of being replaced with only a generic
fallback.

## Context

- ADR 0002 makes the portal a Svelte application served from the factory
  origin. ADR 0000 requires decisions and diagrams to remain reviewable text.
- `MermaidDiagram.svelte` lazy-loads the exact Mermaid dependency
  `11.17.2`. `mermaid.render` is asynchronous and the imported API is shared
  by every component.
- The component already assigns a unique `sf-mermaid-<sequence>` id and marks
  an effect cancelled during cleanup. It does not coordinate currently active
  calls, so those guards do not protect Mermaid's shared internal state.
- The three sequence diagrams attached to issue #86 use constructs supported
  by the pinned Mermaid version. They fail intermittently through the same
  overlap rather than through three separate syntax problems.
- A rejected Mermaid call is caught without retaining or logging the value.
  The UI therefore loses Mermaid's parser location and message and shows one
  generic fallback for every diagnosable failure.
- ADR 0023 treats platform and agent text as untrusted. Mermaid already runs
  with strict security and the resulting SVG is sanitized; detailed error
  text must be displayed as text, never as HTML.
- The previewer's existing tests run real Mermaid in Vitest browser mode and
  can also control deferred promises to prove ordering and stale-result
  behavior.

## Decision

1. All calls to `mermaid.render` in the portal MUST pass through one
   module-level ordered queue.
2. The queue MUST admit the next render after either fulfillment or rejection;
   a failed diagram MUST NOT poison later renders.
3. Each queued call MUST retain a unique id. A component MUST discard both the
   SVG and the diagnostic when its render effect is stale.
4. A source change MUST clear the previous SVG and diagnostic before requesting
   the next render. A valid result after a failure MUST restore the normal
   preview state without remounting.
5. The underlying rejection MUST be logged to the console for debugging.
6. The visible failure MUST preserve Mermaid's safe textual diagnostic,
   including an available parse line. Error text MUST be inserted through
   Svelte's escaped text binding, not as HTML.
7. If a rejection carries no useful message, the UI MAY use a short fallback,
   but diagnosable Mermaid errors MUST NOT be reduced to the current generic
   message.
8. The Mermaid dependency, strict security level, SVG sanitizer, Markdown
   segmentation and preview controls MUST remain unchanged by this issue.
9. Browser regressions MUST cover the three attached diagrams together,
   overlapping/deferred renders, rapid source replacement, stale results,
   detailed errors and recovery after correction.

## Alternatives considered

### Keep concurrent rendering and only improve the error

Rejected. It would reveal individual parse errors but would leave valid
diagrams vulnerable to overlapping access to the shared Mermaid state, which
is the reported intermittent failure.

### Cancel old Mermaid promises

Rejected. `mermaid.render` does not expose a reliable cancellation contract.
The component already discards stale results; queueing controls execution and
the stale guard controls visibility, without pretending an in-progress
library operation was aborted.

### Give each preview a separate Mermaid module instance

Rejected. This would duplicate a substantial dependency object per diagram and
still would not establish a repository-wide initialization or state contract.
It also adds unnecessary complexity for a small frontend fix.

### Upgrade Mermaid first

Rejected. The examples use supported syntax and the current integration
overlaps a shared asynchronous renderer. A dependency upgrade is not supported
by the reproduction and would broaden version and behavior risk.

### Parse before every render

Not selected. Parsing can provide better validation evidence, but it is still
Mermaid singleton work and would add another asynchronous operation. Correct
ordering plus the rejection returned by `render` is the smaller complete fix;
the parser message remains available from the failed render.

## Consequences

### Positive

- Multiple previews and fast edits no longer overlap Mermaid's shared
  renderer.
- Unique ids and stale-effect cancellation remain explicit and testable.
- A real syntax error identifies what Mermaid rejected and can include its
  line while source remains available beside it.
- One rejected render does not prevent correction and later previews.
- Existing strict rendering, sanitization and frontend controls are preserved.

### Costs and risks

- Diagrams on the same page render in sequence, so a slow early diagram may
  delay a later one.
- A queued render still performs work after the component becomes stale; its
  result is ignored rather than forcibly cancelled.
- The error normalizer must avoid assuming all library rejects are `Error`
  instances while not exposing markup.
- Tests need controlled promises in addition to real examples so the race is
  deterministic rather than timing-dependent.

### Follow-ups

No architecture overview, persisted data model or diagram outside the plan is
required: this issue changes an implementation detail of the existing portal
previewer, not system structure or behavior outside the component. The
implementation pull-request description will include the per-example root
cause and verification commands. The pull request remains a draft until review.

## Diagrams

```mermaid
flowchart LR
  changes["Preview source or mounted diagrams"] --> queue["One ordered render queue"]
  queue --> singleton["Shared Mermaid renderer"]
  singleton -->|SVG| current{"Effect still current?"}
  singleton -->|parse error| diagnostic["Log and show escaped detail"]
  current -->|yes| safe["Sanitize SVG and display"]
  current -->|no| discard["Discard stale result"]
  diagnostic --> corrected["Corrected source can queue again"]
```

## Amendments

- 2026-12-06: Initial proposed decision for issue #86.

## References

- [ADR 0000](../../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md)
- [ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md)
- [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
- [Issue #86 plan](plan.md)
