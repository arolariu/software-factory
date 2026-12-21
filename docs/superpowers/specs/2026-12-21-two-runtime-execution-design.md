# Two execution runtimes behind one run contract

**Status:** Approved for implementation planning, 2026-12-21. This describes
a change, not the current release. It requires a successor to ADR 0010 in
the [decision register](../../adr/README.md).

## Why

The owner has ended the experiment in running sessions on a separate, paired
machine. It was never used for work. Keeping the option unavailable would
still leave a service to build, credentials to maintain, and a choice the
owner cannot use. Remove it throughout the product and distribution.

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

The remaining details are proposed engineering choices.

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
Remove the third dispatch path from admission through stop, restart and
completion, including its question and answer channel. Preserve the local
agent's `ask_requester` escalation and normal owner guidance.

## What goes and what stays

| Area | Remove | Preserve |
|---|---|---|
| Native code | The separate five-crate workspace, launcher, transport, embedded UI, proofs, release archives and dedicated build configuration | The [Tauri workspace](../../../src-tauri/), desktop supervisor, native key handling and Node sidecar |
| Server | Pairing, per-machine grants, relay, gateway process, leases, broker, remote tool execution, metadata publisher, run bridge and adapter, private timers, settings, routes, environment parsing and telemetry | Owner setup and grants, repository access, normal background workers, shared network guard, SDK event normalization and local tools |
| Shared contracts | Third-mode schemas, selection and readiness data, questions, delivery manifests, obsolete errors and audit types | Existing two-mode request validation, model choices, limits and refusals |
| Portal | Pairing page and links, counts and polling, commands, setup and relay panels, launch picker for machines, delivery and answer controls, extra runtime lane in Information | Runtime choice, local concurrency, model defaults, evidence, pending decisions, activity, Insights and search for the two supported modes |
| Distribution | Dedicated CI/release workflow and scripts, container Rust build stage and binary copies, desktop gateway packaging, obsolete Cargo environment and ignore entries | Desktop and container builds, shared test inputs, native SDK prerequisites, Git and bundled role packages |

Remove dedicated tests alongside their subjects. Update the architecture
assertions, route tables and matchers, navigation shortcuts, telemetry
templates, loading and recovery states, saved links, tests and fixtures
that embed the old shape. A removed page or endpoint follows the normal
not-found path. A stale selection never starts a run. Preserve valid deep
links. Lay out the Information comparison for two paths, with no empty lane.

### Libraries are not execution permissions

Keep authoring, generation where available, version history, plugin
import/export, plugin-owned server relationships, guarded HTTPS tool
listing and acceptance, and vault-backed secret management. Remove the
default and pinned loadout stores, their APIs, settings, budgets, mount
previews and all derived reference counts and deletion blocks. Keep checks
for real ownership and built-in content. Stop seeding the obsolete
`software-factory` MCP server. Do not remove the local SDK's client tools.

Keep skill name suggestions from the Skills catalog. Drop tool suggestions
that depend on saved loadouts; preserve manual names and their validation.
No editor should imply that saving a name grants tool access. Keep the
[four bundled role packages](../../../agents/) and
[phase binding](../../../src/server/slices/runs/runtimes/factory-managed/agent-binding.ts).
The local SDK still loads just the bundled package for that turn. No new
MCP permissions, local processes, repository hooks, owner package injection
or GitHub-managed customization. The future integration needs its own
selection, versioning and trust decisions.

### Jobs

Remove the unsupported definition-only choice, template defaults, loadout
pickers and catalog reads used only by them. For **new, unsaved** examples
use the runtime matching the example's output policy in the table above.
Review and save still require owner intent. Do not rewrite saved definitions.
Keep empty `skills` and `mcpServers` arrays where required by the existing job
format; reject nonempty selections. Validate API, YAML and scheduler inputs,
including a refreshed definition after a claim conflict. Preserve the
current behavior of supported runtimes and output-policy refusals.

## Upgrade and storage

Follow the [migration rules](../../architecture/data-model.md#migrations).
The [registry](../../../src/server/core/persistence/migrations.ts) ends at
v53 on this branch. Append the next contiguous timestamped migration. Never
remove or renumber an earlier step, even on a fresh install.

- Narrow checks on run defaults, runs, sessions, activity sources, job
  definitions and executions. Clear only an unsupported saved mode, not its
  model choices. Remove the machine foreign key and dedicated settings,
  pairing, authorization, publication, lease, question, audit, assignment,
  pin and blob tables. Retain indexes, constraints and history for surviving
  work. Update required schema objects, version checks and container inputs.
- Remove only the obsolete built-in MCP record and its dependent rows, not
  an owner record with the same name. Remove the obsolete listing source.
  Preserve owner definitions, immutable versions and their secrets. Account
  for foreign-key enforcement being disabled during the migration; do not
  rely on cascading deletes. Check foreign keys before commit.
- A gateway key could have been created at startup without a single run.
  Collect its reference and any dedicated grant or unfinished flow references
  before dropping their tables. Keep only those references durably pending
  across the application commit. Once the matching vault opens, perform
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
  schema as upgrade input. No arbitrary supersets, unknown schema variants
  or broader permission to accept payloads. Work-item validation is unchanged.
- Validate actual run and session values against the **current** two-mode
  schema on every path, including hydration, fast-forward and takeover.
  Use only the current schema for new output. The next ordinary authorized
  metadata write may refresh the schema; no separate write on upgrade.
- Advise owners to upgrade cooperating installations together: an older
  binary can reject a newer published run schema. Do not promise mixed-version
  operation or bypass an older installation's drift protection.

## Decisions and documentation

Follow [ADR 0000](../../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md).
Propose a two-runtime successor to 0010 and explicitly carry over the
single contract, capability checks, owner choice, no fallback and unchanged
customization boundary. Obtain owner acceptance before replacing policy.
Amend affected accepted records by reference, not by editing frozen decisions.
Retire the dedicated proposals (0007-0009, 0016-0017, 0019, 0027-0028)
through the register with owner disposition; keep historical signposts
including 0006 and never reuse numbers.

Remove dedicated guides, plans, specs and diagrams C3b, M4, S7-S9 and L5.
Update the remaining proposals, mixed specs and plans, diagram links and
deployment view, architecture, glossary, capability matrix, data and trust
models, operations, security, proofs, contributor and support material,
agent instructions, product copy, issue template and tracked design notes.
Keep the docs honest about factory-host shell access. The desktop app,
CI executors, job workers and ordinary setup pairing are not retired.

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
- Search tracked paths and contents, including hidden files, for the retired
  name, binaries, protocol, routes, configuration and three-mode language.
  Review each residual hit against the protected history and upgrade scope.
  Do not rename dead code or weaken tests to satisfy a text search.

The builder chooses the exact migration breakdown, compatibility fixture,
local helper names and two-column layout within the existing slices and
design system. No new service, dependency, feature flag or external write
is needed.
