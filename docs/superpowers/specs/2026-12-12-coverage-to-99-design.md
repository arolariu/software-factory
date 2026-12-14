# Raise Enforced TypeScript and Svelte Coverage to 99%

**Date:** 2026-12-12
**Status:** Proposed increase; [implementation plan](../plans/2026-12-12-coverage-to-99.md) unfinished.

## Intent and Why

The repository's Vitest configurations enforce 95% for server/shared code and UI code. At design time,
server/shared coverage was 98.03% statements, 95.34% branches, 99.03% functions, and 98.93% lines. UI coverage was
99.07% statements, 96.08% branches, 99.08% functions, and 99.23% lines.

The new goal is at least 99% for **each aggregate metric in each existing suite**: statements, branches, functions,
and lines for server/shared, and statements, branches, functions, and lines for Svelte UI code. Reaching the target
means covering 241 additional server statements, 701 additional server branches, and 14 additional server lines;
the UI needs 204 additional branches. Server and UI functions, plus UI statements and lines, are already above 99%.

## Goals

- Raise `vitest.config.ts` and `vitest.ui.config.ts` thresholds to 99% for all four metrics.
- Cover behavior at security, parsing, state-machine, persistence, and UI-state boundaries.
- Prefer parameterized malformed-input matrices and state-transition tables over duplicative test setup.
- Keep coverage command timeouts appropriate for V8-instrumented integration work.
- Verify the full test, coverage, type-check, build, Playwright, and Rust gates.

## Non-Goals

- 99% coverage in every individual file. That interpretation requires 784 additional server branches and 239 UI
  branches across 104 files and encourages tests for incidental implementation branches.
- 100% coverage.
- Rust coverage reporting; the existing coverage contract covers TypeScript and Svelte, while Rust remains covered by
  the workspace's `cargo test --workspace --all-targets --locked` gate.
- New production behavior unless a coverage case exposes a real defect.

## Anti-Goals

- Lowering thresholds, adding exclusions, or adding `/* v8 ignore */` comments to make the gate pass.
- Testing implementation details with mock-call-only assertions.
- Duplicating large fixtures or introducing test-only production hooks.
- Counting a timeout increase as coverage; every new branch must be executed by a behavior assertion.

## Approaches Considered

| Approach | Trade-off | Decision |
|---|---|---|
| Aggregate 99% per suite with focused behavior matrices | Measures the whole maintained TypeScript/Svelte system while allowing a few exceptional protocol-parser branches below 99%; still enforces every metric above 99%. | **Selected** |
| 99% for every file | Stronger local pressure, but requires 1,023 additional branch observations across 104 files and many fixture-only parser permutations. | Rejected |
| Global exclusions for generated, parser, or trial code | Produces an easy number but hides risk and contradicts the request. | Rejected |

## Coverage Workstreams

### 1. Security Parsers and Attachment Validation

Extend the existing binary fixtures in `attachment-image-validation.test.ts` and `shared` attachment tests:

- PNG dimensions, chunk ordering, CRC, palette, IDAT, filter-byte, inflate-size, and malformed/truncated cases.
- JPEG marker, frame, DHT/DQT, entropy, padding, and component-table permutations.
- GIF sub-block, palette, dimensions, LZW dictionary, clear/end-code, and truncated-data cases.
- WebP RIFF, chunk ordering, alpha/lossless/animated frame, pixel-budget, and padding cases.
- Queue-concurrency and declared/detected MIME mismatch paths.

These cases cover the largest server concentration: 203 branch gaps in
`attachment-image-validation.ts` plus 46 in `shared/attachments.ts`.

### 2. GitHub Artifact and Portal Boundaries

Add table-driven response and failure variants to the existing GitHub and portal fixtures:

- Conditional/ref responses, malformed or partial provider payloads, optional fields, ETags, paging, provenance, and
  uncertain/recoverable write results in `artifact-github.test.ts`.
- Optional configuration, unavailable token/connection, retry, startup recovery, and ownership paths in `portal.test.ts`.
- Idempotent, stale, conflicting, and unavailable paths in attachment publication, metadata sync, and artifact drift.

This work targets 122 uncovered artifact branches and 72 portal branches, then closes smaller adjacent gaps in
publication and metadata-sync modules.

### 3. Run Engine and Persistence State Matrices

Extend existing run-engine and run-store tests with compact state tables:

- stopped, expired, mirrored, recovering, missing, access-lost, and unexpected-phase transitions;
- null/absent optional snapshot fields and incompatible generation/effect combinations;
- reconstruction of malformed or legacy rows, cursor boundaries, and repeated hydration.

The additions target 50 engine branches, 24 run-store branches, and adjacent module/snapshot gaps.

### 4. UI State and Error Matrices

Extend colocated browser tests rather than moving logic into unit-only helpers:

- `IssuesPage`: stale pagination, failed refresh, scope replacement, unavailable actions, attachment state, composer
  cancellation, and draft/publish error branches.
- `TakeoverDialog`: stale provenance, missing snapshot fields, disabled controls, rejection, and cancellation paths.
- `JobsPage`: empty/scoped/failed reads, schedule errors, diagnostics, and action-state transitions.
- Insights and issue dialogs: empty series, null metrics, unavailable breakdowns, focus restoration, and failed writes.

The first six UI surfaces contain 210 of the 204 branches needed to pass the aggregate target, so later files are
only required if the full gate shows a remaining deficit.

### 5. Threshold Ratchet

After all added tests pass at the measured target:

- change all four server/shared coverage thresholds from 95 to 99;
- change all four UI coverage thresholds from 95 to 99;
- retain the 15-second coverage-only timeout introduced for V8 instrumentation.

## Verification

The implementation is complete only when fresh commands prove:

- `npm run check`;
- `npm test`;
- `npm run coverage` with every server/shared and UI metric at or above 99%;
- `npm run build`;
- `npm run test:browser`;
- `cargo check --workspace --all-targets --locked` and `cargo test --workspace --all-targets --locked` in both Rust
  workspaces.

