# Plan for issue 163

## Problem

The two reported workflow pairs fail together, but their commits do not imply a shared cause.
GitHub Actions evidence separates them:

- Desktop run `50074514249` on `e228187ca634` first fails in `npm run coverage`: the
  Chromium test `fits the laptop row budget at both desktop widths` renders 15 visible rows
  where the test requires 18. The earlier Desktop run `49757975632` instead reaches the
  coverage report and fails the server/shared branch threshold at 94.94% versus 95%. The
  later `main` Desktop run `50298320116` reproduces the row-budget assertion, confirming the
  current Desktop defect is distinct from the earlier coverage deficit.
- BYOC Runner runs `50074514324` and `49757975826` both first fail in `Run Clippy`, on all
  available platform jobs, because `src-byoc/runner/src/session_manager.rs` triggers
  `clippy::collapsible_match` in `truncate_strings_in_value`. The current `main` BYOC run
  `50298319871` reproduces that same error on Linux, Windows and macOS. The check is not
  flaky and is already promoted to an error with `-D warnings`.

PRs #156 and #158 were merged after `e228187ca634`. They changed test/build tooling, split
the former `WorkPages.test.ts`, and restored the 95% coverage gates. Their local and PR
evidence explains the earlier coverage deficit; this plan must preserve those changes and
coordinate rather than duplicate or undo them.

## Goals

- Fix the confirmed BYOC Runner Clippy failure without allowing the lint or weakening
  warning-as-error policy.
- Fix the confirmed Pull requests laptop row-budget regression without relaxing the UI
  behavior assertion, changing unrelated controls, or hiding horizontal overflow.
- Preserve the exact Node, npm, Rust and dependency pins required by ADR 0024.
- Prove the corrected revision with successful Desktop and BYOC Runner workflows and retain
  the original run evidence in the issue or pull request discussion.

## Non-goals

- No new runtime, dependency, migration, protocol, trust boundary or feature flag.
- No changes to the scope or thresholds of the existing coverage, Rust format, Clippy,
  workspace-test, package or sidecar smoke checks.
- No broad UI redesign, desktop packaging redesign or BYOC runner behavior change.
- No retry-only treatment for the recurring BYOC lint or reproducible Desktop row failure.

## Approach

Treat the paired workflow failures as independent defects, then verify the combined revision.
The BYOC repair will rewrite the nested string-match guard in the idiomatic form requested by
Clippy while preserving byte-limited UTF-8 truncation. A focused unit test will cover the
private truncation behavior if existing session-manager tests do not already pin that
boundary. The Desktop repair will reproduce the single moved
`PullRequestsQueue.test.ts` case on the current component, compare its row geometry against
the shell's compact-list rules, and make the smallest local Svelte/CSS correction needed to
show at least 18 rows at 1080 x 720 and 24 at 1440 x 900.

The earlier 94.94% branch-coverage failure is not evidence that the portal row regression is
the same cause. Since #156 and #158 now pass the complete coverage command and remain merged,
the implementation will retain their current coverage and test layout. Do not modify the
global 95% threshold to make this issue pass.

```mermaid
flowchart LR
    E[Compare all four cited runs] --> D[Desktop row-budget regression]
    E --> B[Recurring BYOC Clippy error]
    D --> DC[Repair PullRequestsPage and focused UI test]
    B --> BC[Repair session-manager match and Rust test]
    DC --> V[Run targeted checks and full workflow gates]
    BC --> V
    V --> P[Link successful Desktop and BYOC Runner runs]
```

## Risks

| Risk | Mitigation |
|---|---|
| A CSS change could improve row density while reintroducing horizontal overflow or harming keyboard access. | Keep the existing non-overflow assertion, run the focused browser-backed test at both viewports, and inspect the touched styles for narrow layouts. |
| Rewriting the Clippy guard could alter UTF-8 truncation or redaction payload semantics. | Preserve the helper's exact branch behavior and retain or add boundary tests for short, oversized and non-ASCII values. |
| A source fix passes locally but a workflow still fails in a different step. | Continue through each complete workflow command and all three BYOC platform jobs; do not stop at the first green targeted command. |
| Work duplicates or conflicts with the tooling work from #156 or #158. | Base all edits on current `main` and treat their test split and 95% gate as invariants. Escalate before overlapping tooling/configuration changes. |
| A transient infrastructure failure is mistaken for an application defect. | Record first-failing-step and error-category evidence; only classify as transient after an unchanged-revision rerun succeeds. |

## Pieces

1. **Repair the recurring BYOC Clippy failure.** Simplify the nested
   `Value::String` match guard in `session_manager.rs`, retain the truncation and redaction
   semantics, and add focused coverage only if the existing session-manager suite does not
   already cover the affected boundary. This does not change the workflow or lint policy.
2. **Restore the Pull requests laptop row budget.** Reproduce the moved Chromium test,
   correct the component-local row geometry with the smallest style/markup change, and keep
   the 18-row/24-row and horizontal-overflow assertions intact.
3. **Verify and record both workflow outcomes.** After the two source pieces are on one
   revision, run the relevant local gates, trigger or observe Desktop and BYOC Runner, and
   attach successful run URLs plus the original failure classification to the pull request.
   If the evidence changes to a transient-only failure, include the unchanged-revision
   successful rerun instead. This piece must not edit checks merely to obtain a green run.

```json
{
  "schemaVersion": 2,
  "issueNumber": 163,
  "summary": "Desktop and BYOC Runner failures share a commit history but not a cause: Desktop regressed its laptop row budget after the earlier coverage deficit, while BYOC repeatedly fails Clippy on one session-manager match. Repair each root cause independently, retain all quality gates, and require successful workflow evidence on the combined revision.",
  "goal": "Restore successful Desktop and BYOC Runner workflows without skipping, weakening or duplicating their checks.",
  "nonGoals": [
    "Do not add runtimes, dependencies, migrations, protocol changes, trust boundaries or feature flags.",
    "Do not lower coverage thresholds, allow the Clippy lint or remove package and smoke checks.",
    "Do not redesign the portal, desktop packaging or BYOC runner behavior."
  ],
  "constraints": [
    "Base the work on current main after merged PRs #156 and #158.",
    "Preserve the exact Node 24.22.3, npm 12.2.3 and Rust 1.95.0 toolchain pins and ADR 0024 exact dependency policy.",
    "Keep server/shared and UI coverage gates at 95% for lines, statements, functions and branches.",
    "Keep Rust formatting, Clippy with -D warnings, workspace tests, packaging and workflow checks enabled."
  ],
  "risks": [
    {
      "risk": "A density change could reintroduce horizontal overflow or harm keyboard access.",
      "mitigation": "Keep the existing overflow and geometry assertions, exercise both desktop viewports, and inspect narrow responsive styles."
    },
    {
      "risk": "The Clippy rewrite could change UTF-8 truncation or redaction semantics.",
      "mitigation": "Preserve the exact guard behavior and add boundary tests if existing tests do not cover the affected values."
    },
    {
      "risk": "A targeted check passes while a later workflow step still fails.",
      "mitigation": "Run the complete local gates and require successful Desktop and BYOC Runner jobs on the combined revision."
    },
    {
      "risk": "A transient infrastructure failure could be misclassified as a source defect.",
      "mitigation": "Classify by first failed step and category, and only use transient rerun evidence after an unchanged revision succeeds."
    }
  ],
  "pieces": [
    {
      "id": "repair-byoc-lint",
      "title": "Repair the BYOC session-manager Clippy failure",
      "scope": "Rewrite the nested Value::String match guard in truncate_strings_in_value in the idiomatic Clippy-approved form while preserving byte-limited UTF-8 behavior. Add or retain focused tests for oversized, short and non-ASCII strings. Do not allow the lint or edit workflow thresholds.",
      "targetPaths": [
        "src-byoc/runner/src/session_manager.rs",
        "src-byoc/runner/src/session_manager/tests.rs"
      ],
      "acceptanceChecks": [
        "cargo clippy completes with -D warnings on the BYOC workspace",
        "Session event string truncation still preserves valid UTF-8 and the existing redaction contract"
      ],
      "verification": [
        "cargo fmt --manifest-path src-byoc/Cargo.toml --all -- --check",
        "cargo clippy --locked --manifest-path src-byoc/Cargo.toml --workspace --all-targets -- -D warnings",
        "cargo test --locked --manifest-path src-byoc/Cargo.toml --workspace",
        "bash scripts/test-byoc.sh"
      ],
      "dependsOn": [],
      "visualEvidenceRequired": false
    },
    {
      "id": "repair-desktop-density",
      "title": "Restore the Pull requests laptop row budget",
      "scope": "Reproduce the current PullRequestsQueue Chromium failure and make the smallest component-local Svelte or CSS correction that shows 18 complete rows at 1080x720 and 24 at 1440x900. Keep the no-horizontal-overflow assertion and the existing 95% UI coverage gate.",
      "targetPaths": [
        "src/web/slices/pull-requests/PullRequestsPage.svelte",
        "src/web/slices/pull-requests/PullRequestsQueue.test.ts"
      ],
      "acceptanceChecks": [
        "The Pull requests table shows at least 18 complete rows at 1080x720 and 24 at 1440x900",
        "The table region has no horizontal overflow at either desktop viewport",
        "The browser-backed row-budget test remains enabled and meaningful"
      ],
      "verification": [
        "npm exec -- vitest run --config vitest.ui.config.ts src/web/slices/pull-requests/PullRequestsQueue.test.ts",
        "npm run check",
        "npm run coverage"
      ],
      "dependsOn": [],
      "visualEvidenceRequired": false
    },
    {
      "id": "verify-workflows",
      "title": "Verify and record both corrected workflows",
      "scope": "After the two repairs are combined, run the complete workflow-equivalent local commands and obtain successful Desktop and BYOC Runner runs on the same corrected revision. Record the original first-failing steps, categories and successful run links in the pull request. If a remaining failure is transient, prove it with an unchanged-revision rerun rather than editing the check.",
      "targetPaths": [
        "src-byoc/runner/src/session_manager.rs",
        "src/web/slices/pull-requests/PullRequestsPage.svelte"
      ],
      "acceptanceChecks": [
        "Desktop succeeds through coverage, Rust format, Rust tests and Clippy on the corrected revision",
        "BYOC Runner succeeds on Linux, Windows and macOS through Clippy and workspace tests",
        "The pull request records the four original failure categories and links both successful corrected-revision runs"
      ],
      "verification": [
        "npm run check",
        "npm run coverage",
        "cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check",
        "cargo test --locked --manifest-path src-tauri/Cargo.toml --all-targets",
        "cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings",
        "bash scripts/test-byoc.sh"
      ],
      "dependsOn": [
        "repair-byoc-lint",
        "repair-desktop-density"
      ],
      "visualEvidenceRequired": false
    }
  ]
}
```
