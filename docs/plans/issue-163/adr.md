# Resolve Desktop and BYOC workflow failures at their independent root causes

## Context

Issue #163 cites two revisions where Desktop and BYOC Runner failed on the same commits.
The matching commits are correlation, not causation. The Actions logs establish two
different error categories:

- Desktop run `50074514249` fails a current portal geometry test because only 15 rows fit
  the 1080 x 720 viewport instead of 18. The earlier Desktop run `49757975632` fails a
  server/shared coverage threshold at 94.94%. These are not the same failure.
- BYOC Runner runs `50074514324` and `49757975826` both fail the same Clippy lint at
  `src-byoc/runner/src/session_manager.rs` in the nested `Value::String` guard. The same
  lint remains reproducible on current `main` on Linux, Windows and macOS.

PRs #156 and #158 merged tooling work after the cited `e228187ca634` revision. They preserve
the separate 95% coverage gates, split the large UI suite and record successful coverage
evidence. The repository's ADR index reserves numbered ADR 0025 for CI and quality gates;
it does not currently establish a required-check policy. This file is the issue-level
decision for the planned repair, not a new numbered architecture ADR.

The applicable architecture rules are ADR 0000 (decisions remain explicit and accepted
decisions win), ADR 0024 (exact dependency, runtime and protocol pins), ADR 0032 (behavior
tests stay colocated with their slices), and the BYOC runner boundary in ADRs 0007 and 0027.

## Decision

Classify and repair the workflow failures independently, using the first failed step and
its error category as evidence. Do not infer one shared cause from the commit SHA.

For this issue, the plan will:

1. fix the recurring BYOC `clippy::collapsible_match` diagnostic in source while preserving
   string truncation semantics and `-D warnings`;
2. fix the current Pull requests row-density regression while preserving the row-count and
   no-horizontal-overflow assertions;
3. retain the existing test split, coverage thresholds and exact toolchain pins already
   supplied by merged PRs #156 and #158;
4. require successful Desktop and BYOC Runner workflows on the combined corrected revision;
5. if a failure is instead shown to be transient, document the original evidence and a
   successful rerun of the unchanged revision rather than changing source or checks;
6. update build or test tooling only if root-cause evidence requires it, coordinating with
   the merged work rather than reverting or duplicating it.

The owner-visible scope is limited to restoring established CI behavior. No new framework,
database, service, trust boundary or protocol decision is proposed.

## Alternatives

### Assume both failures have one shared cause

Rejected. The first failing Desktop steps differ, and the BYOC Clippy failure recurs at the
same Rust source location. A shared-cause response would obscure two independent repairs and
could introduce an unrelated tooling change.

### Skip, ignore or soften the affected checks

Rejected. `-D warnings`, the 95% coverage gates, the laptop row budget and overflow checks
are existing quality controls. Disabling or weakening them would satisfy the workflow
mechanically without restoring the behavior they protect.

### Treat every paired failure as transient and rerun it

Rejected. The BYOC lint is reproduced on current `main` and across platforms, and the
Desktop row-budget assertion is reproduced on the latest Desktop run. Reruns alone cannot
repair deterministic source failures.

### Reimplement the tooling work from PRs #156 and #158

Rejected. Those PRs are merged, and their coverage and test-isolation improvements are the
current baseline. The issue should coordinate with that work and avoid a second tooling
refactor.

## Consequences

- The plan can assign the BYOC and Desktop repairs independently, then require one combined
  verification revision before the issue is complete.
- Reviewers can trace each repair to a concrete first failure and avoid treating a green
  rerun of an unrelated check as proof.
- The Clippy, coverage, geometry and packaging checks remain strict; implementation pieces
  may need small behavior or style corrections rather than configuration workarounds.
- No numbered ADR index or architecture diagram changes are needed because the decision
  introduces no architectural capability or new trust boundary.
- Successful GitHub Actions URLs, rather than local checks alone, are required completion
  evidence for the two named workflows.
