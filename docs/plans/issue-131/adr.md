---
status: proposed
date: 2026-12-13
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Expose run runtime as a backward-compatible read projection

Issue #131 adds runtime visibility to the Runs table and filter. The runtime shown in the portal is a read-time projection of the run's existing `workMode`; it is not another persisted fact and it does not alter runtime selection or execution.

## Context

ADR 0010 defines exactly three runtimes behind one contract: GitHub-managed, factory-managed and BYOC. The glossary binds a run to its chosen runtime for its full life. In the current implementation, `RunRecord.workMode` is the durable runtime decision for agentic runs and is already returned as `workMode` by `/api/runs` and the paginated connection run response. Current local run creation admits only `github_managed` and `factory_managed`, while the jobs contract already recognizes all three values including `byoc`.

`RunsPage.svelte` currently fetches the complete 30-day overview, scopes and filters it in the browser, then sorts and partitions rows into active groups and recently finished runs. Existing work-mode presentation supports only the two locally startable values. The page has no Runtime column, and the overview has no cursor pagination. A separate connection-scoped endpoint is cursor-paginated and returns a smaller row DTO.

The issue requires the Runs tab to show and filter GitHub, software-factory and BYOC, but explicitly excludes changing runtime selection, scheduling and execution. It also requires missing or unknown values to render safely. Replacing the persisted field or widening the start-run contract would violate those boundaries.

## Decision

1. `RunRecord.workMode` remains the sole durable source of a run's runtime. The implementation MUST NOT add a runtime database column, derive runtime from sessions or providers, or change run creation.
2. A generic shared runtime definition identifies the complete presentation/read vocabulary `github_managed`, `factory_managed` and `byoc`. The existing jobs schema reuses that definition so the same ids are not duplicated.
3. Run read contracts gain an additive nullable `runtime` property. Overview and paginated row builders derive it through one null-safe shared normalizer from `workMode`. Known values preserve their canonical ids; missing or unrecognized values become `null`.
4. Existing `workMode` remains in responses for compatibility. Start-run requests, run options, defaults and persistence remain on the existing locally startable two-value contract; supporting a BYOC read value MUST NOT make BYOC launchable.
5. The Runs page owns a typed text label map: `github_managed` -> `GitHub`, `factory_managed` -> `software-factory`, and `byoc` -> `BYOC`. Null or unrecognized values render `Unknown`.
6. Runtime filtering is single-select with All plus the three labels because current Runs filters are single-value or independent toggles, not multi-select facets. The selected id is represented by the `runtime` URL query parameter and omitted for All.
7. The runtime predicate is applied to the complete scoped overview together with the existing search, stage and facet predicates, before the established sort and grouping functions. This gives AND semantics and preserves clearing, refresh and sort behavior.
8. The paginated connection-scoped DTO carries the same runtime field, but this issue does not add pagination to the global Runs overview or a new server-side filter endpoint.
9. Runtime identity is always text-visible. A badge or chip MAY use color, but the runtime name MUST remain its accessible and visual primary signal.
10. Focused schema/server tests cover all three read values, missing/unknown normalization and launch compatibility. Svelte component tests cover labels, Unknown, URL state, combined filters and clearing.

## Alternatives considered

- **Read `workMode` directly in the Runs component.** Rejected. It leaves BYOC outside the read presentation type, duplicates unknown handling in the view and does not give the paginated run DTO an explicit, normalized runtime contract.
- **Replace `workMode` with `runtime` everywhere.** Rejected. That is a broad API, persistence and execution rename unrelated to this UI feature and is not backward compatible.
- **Add BYOC to the start-run and persistence constraints.** Rejected. It would imply that the current agentic run engine can schedule and execute BYOC runs, while issue #131 explicitly excludes changing selection, scheduling or execution.
- **Add server-side runtime query parameters and pagination to `/api/runs`.** Rejected. The current endpoint returns a complete overview and its existing filters are client-side; adding a cursor/page contract would be a redesign unrelated to the column.
- **Use a multiselect filter.** Rejected for this page. Its existing controls use single stage selection and independent boolean toggles, and the requirement asks for multi-value filtering only when that existing pattern applies.
- **Group unknown values with a known runtime.** Rejected. That would misrepresent the source of truth. Unknown remains text-visible under All and cannot match an explicit runtime selection.

## Consequences

- **Good:** The Runs table and paginated run shape use one additive, defensive runtime contract for all three established runtime ids.
- **Good:** Existing run consumers can continue reading `workMode`, and launch, scheduling and execution behavior are unchanged.
- **Good:** The runtime filter follows the page's existing client-side composition and URL initialization patterns without introducing a new request shape.
- **Good:** Missing and future unknown values remain visible instead of failing or being silently relabelled.
- **Cost:** Server and shared code contain a small projection/normalizer in addition to the persisted `workMode` field.
- **Cost:** The UI maintains a presentation-label map separate from canonical runtime ids because the issue's display copy differs from internal identifiers.
- **Limitation:** This read contract makes BYOC representable and testable in run DTOs, but it does not implement a BYOC agentic-run adapter or create locally startable BYOC runs.
- **Follow-up:** When BYOC run execution is integrated, it MUST populate the same runtime decision in `workMode`; the Runs presentation requires no second field or provider inference.

## References

- [ADR 0010: Agent work runs on one of three runtimes behind one run contract](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)
- [ADR 0018: Runs follow one state machine and write through one effect ledger](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)
- [Runtime capability matrix](../../architecture/runtime-capability-matrix.md)
- [Repository glossary: Runs and runtimes](../../../GLOSSARY.md)
