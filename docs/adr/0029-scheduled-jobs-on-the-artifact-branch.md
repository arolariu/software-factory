---
status: proposed
date: 2026-12-10
supersedes: []
superseded_by: []
amends: ["0004", "0018"]
amended_by: []
---

# Scheduled Copilot jobs live on the repository artifact branch with owner-verified multi-instance sync and Git-CAS slot claims

Software Factory stores each scheduled job's YAML definition, immutable instruction versions, execution history, neutralized outputs, and staged drafts under `jobs/<job-id>/` on its target repository's owner-scoped orphan artifact branch (`software-factory-artifacts-<owner-alias>`). Multiple instances owned by the same owner stay synchronized via owner-verified fast-forward using GitHub-verified commits and conditional ETag reads, while a local SQLite read-through cache serves instant reads and tracks idempotent publish effects. Concurrent cron slots are deduplicated without an external lock service by writing deterministic compare-and-swap slot claims onto the artifact branch, and every external publication remains an explicit, neutralized owner action.

## Context

The portal's Jobs workbench previously stored job definitions in browser `localStorage`, which meant jobs were tied to one browser profile, could not synchronize across multiple platforms run by the same owner, and had no server-side execution or cron scheduling.

The factory's architecture already establishes the governing constraints:

- **ADR 0004** forbids adding an external database or third-party coordination service; `factory.sqlite` is local to one instance and `credentials.sqlite` holds only secrets.
- **ADR 0037** defines `factory_managed` and `github_managed` behind one capability-checked contract with no automatic fallback.
- **ADR 0011** establishes one owner per instance, no feature flags, and owner-initiated external writes.
- **ADR 0012** defines the GitHub-managed draft PR workflow using a tracking issue and `assignCopilot`.
- **ADR 0015** routes repository storage and platform reads/writes behind one connector boundary (`ArtifactStore` and repository connectors).
- **ADR 0018** requires idempotent owner operations carrying a `requestId` and an effect ledger (reserve, perform, confirm; uncertain outcomes reconcile rather than blindly retrying).
- **ADR 0020** mandates conditional ETag polling so background synchronization stays within GitHub rate budgets.
- **ADR 0021** requires every module to own its tables through forward-only timestamped migrations.
- **ADR 0022** requires short-lived tokens from the identity token service for named purposes, never logged or persisted outside the vault.
- **ADR 0023** requires every platform/agent text crossing a boundary to be fenced when entering prompts, neutralized before writing to platforms, and fail-closed on untrusted branch commits.
- **ADR 0024** requires exact dependency pins.
- The Phase 1 artifact-branch design ([artifact storage](../architecture/data-model.md#artifact-branch), issue #91) established the owner-scoped orphan branch `software-factory-artifacts-<owner-alias>` (`parents: []`, zero `.github/workflows/`) with a root `manifest.json`, active `attachments/`, and reserved `jobs/` and `workers/` namespaces, initially assuming a single-writer branch where any remote head advance triggered branch drift.

## Decision

1. **One repository per scheduled job.** Every scheduled job MUST belong to exactly one connected repository and live exclusively on that repository's bound artifact branch (`software-factory-artifacts-<owner-alias>`). Target repository identity is anchored at creation and read-only afterward; the portal aggregates jobs across all connected repositories.
2. **Per-job folder layout on the artifact branch.** This decision amends the Phase 1 artifact-branch design ([artifact storage](../architecture/data-model.md#artifact-branch)) to store each job under `jobs/<job-id>/`:
   - `jobs/<job-id>/job.yaml` (≤ 64 KiB): current job contract, metadata, `currentVersion`, and lifecycle status (`active`, `paused`, or `deleted` tombstone with `deletedAt`; branch history is never rewritten and deleted slugs stay retired).
   - `jobs/<job-id>/versions/v<N>.yaml` (≤ 64 KiB, write-once immutable): snapshot of instructions and job contract for version `N`. Saving a new instruction version writes `versions/v<N+1>.yaml` and updates `job.yaml` in one atomic commit.
   - `jobs/<job-id>/runs/<run-key>.yaml` (≤ 128 KiB): execution metadata, timing, lease, measured credits, outcome, neutralized `inputSnapshot`, neutralized `output.reportMarkdown`, external references, and staged `drafts[]`.
3. **Signed commits via GraphQL `createCommitOnBranch`.** Existing-branch commits through `ArtifactStore` (`putArtifact` and multi-file `commitArtifacts`) MUST use GitHub GraphQL `createCommitOnBranch` with `expectedHeadOid` compare-and-swap so user-to-server tokens produce GitHub-verified signed commits (`verified === true`). Initial orphan branch creation (`parents: []`) continues to use the REST Git Data API.
4. **Owner-verified multi-instance fast-forward.** This decision amends the Phase 1 single-writer drift rule: when the remote head of `software-factory-artifacts-<owner-alias>` is ahead of `last_factory_commit_sha`, `ArtifactStore` MAY fast-forward automatically only if every commit in `last_factory_commit_sha..remote_head` passes all fail-closed checks:
   - Non-truncated compare (`status === 'ahead'`, ≤ 50 commits, < 300 changed files) with strictly linear or fast-forward history.
   - Cryptographic commit signature verified by GitHub (`verification.verified === true`), `author.id` strictly matching the connection's authenticated owner `subject` on that host (`github.com` or `*.ghe.com`), AND `committer.id === connection.subject || committer.login === 'web-flow'` (blocking collaborator GPG spoofing where a collaborator signs a commit using the owner's author identity). Adopting a pre-existing artifact branch likewise verifies full orphan-lineage provenance from the root commit before marking the branch `ready`.
   - Safe tree and namespace immutability: no `.github/` or unknown paths, no mutation or deletion of `manifest.json`, `attachments/*`, or existing `jobs/*/versions/v*.yaml`, and no deletions under `jobs/*` (append-only `attachments/*` additions remain permitted).
   - Strict YAML 1.2 validation (exact-pinned `yaml`, core schema, zero alias expansion, explicit byte caps) and complete job/version referential integrity (every active/paused `job.yaml` has valid `versions/v1..v<currentVersion>.yaml` snapshots) for every added or modified file under `jobs/`.
   Any commit failing any check MUST transition the branch to `drifted` (`EXTERNAL_COMMITS_DETECTED` or `FOREIGN_BRANCH_CONTENT`) and pause writes and job execution until the owner loads and inspects all changed files via paginated drift review (`GET /api/connections/:id/artifacts/branch/drift?offset=&limit=`) and explicitly acknowledges drift.
5. **Local SQLite read-through cache and module ownership (ADRs 0004, 0021, 0032).** The `jobs` slice (`src/server/slices/jobs/`) MUST own all `job_*` tables via forward-only migration `20261210150000-jobs-store.sql`: `job_instance_meta`, `job_branch_sync`, `job_records` (including `last_schedule_error_code` / `last_schedule_error_at` diagnostics), `job_versions`, `job_runs`, `job_draft_publish_effects`, `job_github_launch_effects`, and `job_pending_completions` (durable local retry queue for finished run completions). `artifacts` (`src/server/slices/artifacts/`) owns the tables in [its fence](../../src/server/slices/artifacts/fence.json). Incremental sync fetches only changed blob SHAs and polls remote refs with conditional `If-None-Match` ETags (ADR 0020).
6. **Multi-instance cron scheduling via Git-CAS slot claims.** Scheduled jobs evaluate 5-field cron expressions in validated IANA timezones with a 10-minute catch-up window (preventing offline missed-run storms) and a 45-minute execution lease. To claim a due slot, an instance commits `jobs/<job-id>/runs/sched-<YYYYMMDDTHHMMZ>.yaml` (`outcome: running`, `claimedByInstanceId`, `leaseExpiresAt`) with `expectedHeadOid`. Only one instance's compare-and-swap succeeds; losing instances fast-forward, observe the claimed slot, and skip execution. Manual `Run now` triggers use unique keys (`manual-<YYYYMMDDTHHMMSSZ>-<hex6>`).
   Use one callback-free Croner calendar for stored definitions, previews and dispatch. Restricted day fields match either day unless `+` prefixes the weekday. Fixed times in a spring gap move to the first valid minute on that local date, or skip the occurrence if the gap ends at midnight. They run once in an overlap. Intervals skip gaps and can run twice in an overlap. Translate existing numeric steps in memory, never rewrite history. Select only the latest due minute since creation in the inclusive catch-up window. [Upgrade all schedulers together](../operations.md#upgrade-job-calendars): Git deduplicates the same UTC slot, not two different calendars.
7. **Capability-checked execution without fallback (ADRs 0037, 0012).** Job dispatch checks runtime capabilities explicitly and NEVER falls back across runtimes:
   - `factory_managed`: runs on `github.com` and `*.ghe.com` for `report_only` and `draft_issues` (rejects `draft_pr` with `CAPABILITY_UNAVAILABLE`) using an in-process Copilot SDK session with bounded, fenced repository context (ADR 0023).
   - `github_managed`: runs on `github.com` only for `draft_pr` (rejects `*.ghe.com`, `report_only`, and `draft_issues` with `CAPABILITY_UNAVAILABLE`), creating a neutralized tracking issue with a hidden reconciliation marker and invoking `assignCopilot` via `github-port.ts`, backed by `job_github_launch_effects`.
   - Both keep `skills` and `mcpServers` as empty arrays. The job reader and editor reject nonempty selections rather than changing a saved contract.
8. **No secrets or raw transcripts on the branch; owner-gated publication (ADRs 0011, 0018, 0022, 0023).** Secrets, tokens, vault values, and raw Copilot transcripts MUST NEVER be committed to `software-factory-artifacts-<owner-alias>`. Persisted `inputSnapshot`, `output.reportMarkdown`, and `drafts[]` MUST pass `neutralizeGitHubText`, explicit size caps, and secret-pattern redaction before commit. Publishing a staged draft issue requires an explicit owner action carrying a `requestId`, flows through `job_draft_publish_effects` (amending ADR 0018's effect ledger set for job-scoped publications), acquires a cross-instance Git-CAS `'publishing'` claim on the run YAML before writing to GitHub, neutralizes title/body/labels while embedding a hidden reconciliation marker (`<!-- software-factory:job-draft:... -->`), and records the published issue number and URL back onto the run YAML.
9. **No browser `localStorage` persistence.** The Jobs portal workbench (`src/web/slices/jobs/`) MUST read and mutate jobs solely through the factory HTTP API (`/api/jobs`, `/api/jobs/sync`, `/api/connections/:id/jobs/...`) with CSRF protection and idempotent `requestId`s.

## Considered options

- **Per-job folder layout + Git-CAS slot claims + SQLite read-through cache.** Each job owns `jobs/<job-id>/{job.yaml, versions/vN.yaml, runs/<run-key>.yaml}` on its repository's artifact branch; instances sync via owner-verified fast-forward and deduplicate cron runs with Git CAS commits. **Chosen.**
- **Single flat YAML (`jobs/<job-id>.yaml`) with Git-history version reconstruction.** Fewer files in the tree, but requires N+1 GitHub commit/file queries for version diffs, hits size limits with run history, and causes write collisions between contract edits and finishing runs. Rejected.
- **Split-state (job YAML on Git, runs and scheduler local in SQLite).** Avoids run-state commits, but breaks cross-instance visibility of run history, outputs, credits, and staged drafts, and leaves multi-instance cron deduplication unsolved without an external lock server. Rejected.

## Consequences

- **Good:** Multiple instances run by the same owner share full job definitions, version diffs, run outputs, credits, and staged drafts with zero external infrastructure; concurrent cron executions deduplicate atomically via Git CAS; signed-commit and owner-ID verification prevents collaborator tampering while allowing safe multi-instance sync.
- **Cost:** Each job execution produces 2–3 small commits on the orphan artifact branch (claim, completion, optional draft resolution), consuming primary and secondary GitHub API write quota; large run histories require lazy SHA-based blob reads and bounded run payloads (128 KiB per run file).
- **Open work:** Azure DevOps artifact storage.

## Diagrams

[Server components](../architecture/diagrams/c3a-factory-server-components.md) ·
[Trust boundaries](../architecture/diagrams/t1-trust-boundaries-and-data-flows.md) ·
[Metadata sync](../architecture/diagrams/s13-artifact-sync.md) ·
[Slot claims](../architecture/diagrams/s15-job-claims.md)

## Amendments

- 2026-12-10: Proposed alongside the scheduled-jobs implementation and end-to-end verification suite.
- 2026-12-22, implementation note on rule 4: the one permitted change to `manifest.json` is
  the v1 to v2 upgrade. [ADR 0037](0037-two-execution-runtimes.md#amendments) records when an
  installation makes it.
- 2026-12-24, implementation note on rule 4: there is a second path for commits that are not verified
  as the owner's. The factory still fast-forwards a linear chain of up to 250 commits and fewer than
  300 files if it only adds images under `attachments/`, adds or changes valid files under
  `work-items/` and `runs/`, or upgrades the manifest. A change under `jobs/` always needs verified
  owner commits.

## References

- [Job execution](../architecture/README.md#schedule-a-job) · [YAML schemas](../../src/shared/slices/jobs/yaml-schema.ts)
- [artifact branch](../architecture/data-model.md#artifact-branch) and [issue 91 decision](issue-decisions.md#artifact-storage)
- [ADR 0004](0004-storage-embedded-sqlite-and-a-separate-vault.md) · [ADR 0037](0037-two-execution-runtimes.md) · [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) · [ADR 0012](0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md) · [ADR 0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) · [ADR 0020](0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) · [ADR 0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) · [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) · [ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) · [ADR 0024](0024-the-factory-pins-sdk-runtime-and-protocol-versions.md)
- [Data model](../architecture/data-model.md) · [Threat model](../architecture/threat-model.md) · [Glossary](../../GLOSSARY.md)
