# Decisions from completed issue runs

These notes consolidate the `adr.md` proposals that accompanied completed plans in this
repository. They explain the resulting behavior without repeating plan steps or individual
review verdicts. Issue numbers identify the original work. For the exact proposal and
review history, use `git log -- docs/plans/issue-<number>/` or the
[pre-cleanup tree](https://github.com/arolariu/software-factory/tree/636c39b21f31fabf607d36c17e8235161fe9c522/docs/plans).
For policy, use the [numbered ADRs](README.md).

## Portal and desktop

| Issue | Rationale and current reference |
|---|---|
| 35 | Reuse the web application behind a [Tauri shell](../../src-tauri/app/) and a [supervised sidecar](../../src-tauri/supervisor/). The native proxy and key store keep the browser independent of the sidecar's ephemeral port and vault key. |
| 41, 52 | Settings saves and accepted starts from an issue row report at the [app shell](../../src/web/shell/AppShell.svelte), so navigation does not lose feedback. A start made while publishing, and any refused or unconfirmed start, reports on the Issues page. A start receipt confirms acceptance, not completion. |
| 44 | [Information](../../src/web/slices/information/) explains runtime choices without modifying a repository. Describing a runtime does not grant access to it. |
| 46, 59 | The [rail](../../src/web/shell/layout/RailCredits.svelte) shows the reported Copilot balance and the [top bar](../../src/web/shell/layout/ShellActivity.svelte) the measured usage. Dollar amounts are labelled as estimates. An estimate is not a bill. |
| 82, 84 | Link from a [run](../../src/web/slices/runs/) to its PR and from [Pull requests](../../src/web/slices/pull-requests/PullRequestsPage.svelte) to an associated run. A missing association is not evidence of a failed check. |

## Repositories and work items

| Issue | Rationale and current reference |
|---|---|
| 39, 83 | Recover an unavailable source through the existing [Sync queue](../../src/server/slices/repositories/sync.ts), not a new synchronous provider fetch. The [Issues page](../../src/web/slices/issues/IssuesPage.svelte) also bounds its recovery attempt per load. |
| 43, 45 | Return the new description with the creation result. Start work against the returned issue key as a separate operation; a start retry must not recreate the issue. See the [composer](../../src/web/slices/issues/components/IssueComposerPanel.svelte). |
| 55, 133 | [Skill generation](../../src/server/slices/skills/generation.ts) produces an editable proposal, not a saved version. The [bundled role packages](../../agents/) distinguish planner, implementer, reviewer and merger guidance. The resolver cannot authorize the merge. |
| 61, 78 | Validate a [draft suggestion](../../src/server/slices/issues/drafting/drafter.ts) as a unit before replacing editor fields. The server, not the tool-less session, reads bounded [documentation excerpts](../../src/server/slices/repositories/documentation/github-documentation.ts): over REST for GitHub.com, without a clone, and from the local repository for Classic Git. |
| 85 | [Issue views](../../src/server/slices/repositories/provider.ts) distinguish Closed from Archived by normalized close reason without adding a third platform lifecycle state. |
| 87 | The [edit dialog](../../src/web/slices/issues/IssueEditDialog.svelte) uses field-level suggestions and sends supported changes against the expected revision. A stale revision must not overwrite someone else's update. |

## Runs, evidence and cost

| Issue | Rationale and current reference |
|---|---|
| 64, 71, 76 | Resolve conflicts in a bounded pre-merge stage. Record each [attempt](../../src/server/slices/runs/commands/decisions-and-actions.ts), including optional guidance, separately from stage status. A guided retry stays on the same run. Configured and observed models are distinct. |
| 66, 74 | A clean mention verdict can trigger [native Copilot review](../../src/server/slices/runs/runtimes/github-managed/pieces.ts) once per head. Findings use the existing fix path and budget rather than starting an independent remediation loop. |
| 69, 98 | Keep [stage costs](../../src/server/slices/runs/costs.ts) across restarts. [Insights](../../src/server/slices/insights/attribution.ts) derives summary and drill-down results from measured history, not current-session memory. |
| 77 | [Visual evidence](../../src/server/slices/runs/instructions/visual-evidence-policy.ts) distinguishes a drafting placeholder from completion evidence. Enabling the check does not require completed screenshots just to describe future work. |
| 122 | [ADR 0031](0031-vendor-neutral-opentelemetry-with-unified-console-sink.md) replaces the initial collector-only approach with correlated browser and server records, bounded local output and optional OTLP export. |

## Artifact storage

| Issue | Rationale and current reference |
|---|---|
| 91 | Keep uploaded screenshots off the default branch. Use an [owner-scoped orphan branch](../architecture/data-model.md#artifact-branch), expected-head writes, upload receipts and authenticated preview. A receipt belongs to one connection and batch. A branch name does not restrict read access. |
| 124 | Publish [metadata schemas](../../src/shared/slices/artifacts/branch-metadata.ts) alongside work-item and run snapshots. Verify published contracts against the local catalog; a repository cannot redefine what the factory accepts. Older branches without sibling schemas still use local validation. |
