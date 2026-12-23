# Two execution runtimes behind one run contract

**Status:** Accepted execution policy, 2026-12-21. See
[ADR 0037](../../adr/0037-two-execution-runtimes.md).

The factory builds and ships one server and portal. Both supported runtimes
use the same run contract. The [capability matrix](../../architecture/runtime-capability-matrix.md)
explains the available choices and the factory host's trust boundary.

## Owner decisions

- Support **GitHub-managed** and **factory-managed** execution only. Remove
  active references, including in documentation. Keep protected decision
  history, merged migrations and the evidence needed to test upgrades.
- Keep **Agents**, **Skills**, **Plugins** and **MCP Servers** as usable
  libraries. Connecting these to factory-managed runs is a **separate
  follow-up**. Do not carry over role assignments or delivery controls.
- No history viewer, special backup, export or conversion of past work.
  Preserve unrelated data and the normal database upgrade procedure.
- Keep the existing artifact-branch format. Its reserved `workers` field is
  inert. Do not rewrite repositories to remove it.

## Approaches

1. **In-place removal (selected).** Ship the narrower contract, server,
   portal, schema cleanup and packages together. Recognize the previous
   published run schema for reads only. This protects repositories that
   used only the two surviving runtimes, at the cost of one narrow format
   compatibility case.
2. **New artifact format.** A new manifest version could omit the reserved
   field. It would require another upgrade path, changes to provenance
   checks and coordination between installations just to remove an unused
   field. The owner preferred not to migrate repository manifests.

## What the owner can do

| Context | Supported choices |
|---|---|
| GitHub.com issue | GitHub-managed or factory-managed, subject to existing access and availability checks |
| Classic Git issue | Factory-managed only |
| Scheduled job on a supported GitHub.com repository | Factory-managed for reports or draft issues; GitHub-managed for a draft PR |
| Drafting and issue brainstorming | Unchanged, tool-free local sessions |

Keep the [wire field](../../../src/shared/slices/runs/schemas.ts) `workMode`
and values `github_managed` and `factory_managed`. Do not rename existing
states, roles or activity categories. `engine` remains an event source, not
a third runtime. Keep the existing Team runs policy values; `all` permits
both supported modes where available.

For a new run, prefer an available saved choice, then GitHub-managed, then
factory-managed. When neither is available, return the relevant failure
reason and no actionable default. Recheck the exact requested mode at
start. Reject unsupported values and removed selection fields before a
write. Never reinterpret a request, retry, resumed run or saved job as
permission to execute somewhere else.

Keep the run engine, single-PR phases, plan decisions, effect ledger,
receipts, local session supervision, conflict handling, visual evidence,
owner-confirmed merge, cross-device ownership, activity and cost reporting.
Keep the local agent's `ask_requester` escalation and normal owner guidance.
Support valid deep links and use the ordinary not-found path for unknown
pages and endpoints. A stale selection never starts a run.

### Libraries are not execution permissions

Keep authoring, generation where available, version history, plugin
import/export, plugin-owned server relationships, guarded HTTPS tool
listing and acceptance, and vault-backed secret management. Keep checks
for real ownership and read-only built-in content. The local SDK's client
tools are distinct from owner-configured MCP servers.

Offer skill name suggestions from the Skills catalog without fetching tools.
Keep manual names and their validation.
No editor should imply that saving a name grants tool access. Keep the
[four bundled role packages](../../../agents/) and
[phase binding](../../../src/server/slices/runs/runtimes/factory-managed/agent-binding.ts).
The local SDK still loads just the bundled package for that turn. No new
MCP permissions, local processes, repository hooks, owner package injection
or GitHub-managed customization. The future integration needs its own
selection, versioning and trust decisions.

### Jobs

For starter templates, choose the runtime matching the example's output
policy in the table above.
Review and save still require owner intent. Do not rewrite saved definitions.
Keep empty `skills` and `mcpServers` arrays where required by the existing job
format; reject nonempty selections. Validate API, YAML and scheduler inputs,
including a refreshed definition after a claim conflict. Preserve the
current behavior of supported runtimes and output-policy refusals.

## Upgrade and storage

Follow the [migration rules](../../architecture/data-model.md#migrations).
[Migration 54](../../../src/server/core/persistence/migrations/20261221093000-core-two-runtimes.sql)
follows the registered v53 prefix on upgrades and new installations. Never
remove or renumber an earlier step.

- Narrow checks on run defaults, runs, sessions, activity sources, job
  definitions and executions. Clear only an unsupported saved mode, not its
  model choices. Drop obsolete execution, assignment and credential tables.
  Retain indexes, constraints and history for surviving work.
- Remove only the obsolete built-in MCP record and its dependent rows, not
  an owner record with the same name. Retire the obsolete listing source for
  writes. Keep its reviews read-only without reviving superseded tools.
  Preserve owner definitions, immutable versions and their secrets. Account
  for foreign-key enforcement being disabled during the migration; do not
  rely on cascading deletes. Check foreign keys before commit.
- Collect obsolete key, grant and flow references before dropping their
  tables, even on an installation with no runs. Keep only those references
  durably pending across the application commit. Never initialize a replacement
  vault or marker with cleanup pending. Once the matching vault opens, perform
  idempotent deletion and clear each pending reference only after success.
  On failure surface the error and retain the reference for restart. Do not
  scan or clear unrelated vault entries, log secrets or call a provider.
- No historical workloads are expected. If actual runs, job versions or
  unresolved effects would be lost or misclassified, fail the upgrade
  transaction with an actionable diagnostic. Do not manufacture completion,
  silently discard owner work or run it elsewhere. Unsupported incoming job
  documents follow the existing invalid-document path, not a fallback.

## Artifact compatibility

The [manifest](../../../src/shared/slices/artifacts/manifest.ts) reserves
`workers` in **both** v1 and v2. Keep it in the format only. Remove publication,
write and retry paths for that namespace. Do not delete existing Git objects
or relax checks on immutable paths, provenance, branch drift or ownership.

Even a factory using only GitHub-managed runs may have written the old
`runs/schema.json`. [Schema verification](../../../src/shared/slices/artifacts/branch-metadata.ts)
checks the whole document. A naive enum change would reject the branch
before [hydration](../../../src/server/slices/artifacts/metadata-sync/hydrator.ts)
can read any work.

- Trust only the current schema and the exact previously published run
  schema as upgrade input. Compare JSON values: ignore whitespace and object
  key order, not array order. No arbitrary supersets, unknown schema variants
  or broader permission to accept payloads. Work-item validation is unchanged.
- Validate actual run and session values against the **current** two-mode
  schema on every path, including hydration, fast-forward and takeover.
  Use only the current schema for new output. The next ordinary authorized
  metadata write may refresh the schema; no separate write on upgrade.
  ([ADR 0037](../../adr/0037-two-execution-runtimes.md#amendments) later added
  one automatic write for idle branches.)
- Advise owners to upgrade cooperating installations together: an older
  binary can reject a newer published run schema. Do not promise mixed-version
  operation or bypass an older installation's drift protection.

## Acceptance

- Exercise both remaining runtimes, Classic Git, unavailable choices,
  stale requests, stop/recovery, jobs and catalog operations. Verify no
  extra process starts, no removed endpoint is polled, and no owner
  customization reaches a session.
- Test clean and populated v53 upgrades, preservation of unrelated data,
  interrupted credential cleanup, foreign-key integrity and refusal of
  unexpected work. Read valid existing manifests and the previous schema;
  reject altered schemas and unsupported payloads. Check the next normal
  write emits only the current schema.
- Run the [documented checks](../../../CONTRIBUTING.md#work-locally):
  diagnostics, separate server and UI coverage gates, build, browser flows
  and applicable desktop and Linux image smoke tests. Check shipped contents,
  not just source. Verify relative links, architecture checks and the
  [container allowlist](../../../.containerignore).
- Check the shipped files, routes, instructions and documentation against
  [ADR 0037](../../adr/0037-two-execution-runtimes.md). Preserve only
  protected history and necessary upgrade inputs.
