# Working on Software Factory

Software Factory is a self-hosted portal for one owner to turn GitHub issues
into reviewed pull requests with Copilot. Start with the [documentation map](docs/README.md).

## Read first

1. Use the [glossary](GLOSSARY.md) and [architecture overview](docs/architecture/README.md).
   Follow links there to the implementation, rather than guessing module names.
2. Read the [ADR index](docs/adr/README.md) and each decision the change touches.
   Read the relevant spec and plan if there is one. A proposal is not a shipped feature.
3. For runs, read the [capability matrix](docs/architecture/runtime-capability-matrix.md),
   [runtime contract](docs/superpowers/specs/2026-11-29-runtime-contract-design.md) and
   [run engine design](docs/superpowers/specs/2026-11-29-run-engine-design.md).
   Confirm wire values, states and limits against the [shared constants](src/shared/slices/runs/constants.ts),
   [schemas](src/shared/slices/runs/schemas.ts) and [server types](src/server/slices/runs/types.ts).
4. Before changing storage, read the [database guide](docs/architecture/database.md) and
   the [data model](docs/architecture/data-model.md).
   Before moving credentials, agent text or any data across a boundary, read the
   [threat model](docs/architecture/threat-model.md).

## Invariants

- One owner per instance. No sharing, tenants, new feature flags or preview gates.
  Check actual preconditions and give an actionable reason for unavailable operations.
- Keep features in the matching `src/{shared,server,web}/slices/` directories.
  Follow the [import boundaries](docs/adr/0032-vertical-slice-architecture-across-shared-server-and-web.md)
  and [architecture checks](src/server/core/architecture-rules.test.ts). Each slice's
  `fence.json` says what others may use of it, which slices it uses and which tables it owns.
- Search for an existing type before adding one. Use the `…Dto` for API data, keep
  single-file types private, and add an exception only with a reason
  ([where types live](CONTRIBUTING.md#where-types-live)).
- Use capabilities outside the [runtime adapters](src/server/slices/runs/runtimes/).
  GitHub.com issues support `github_managed` and `factory_managed`; Classic Git
  supports only `factory_managed`. Never silently change runtime.
- Keep owner agents, skills, plugins and MCP definitions separate from execution
  ([ADR 0037](docs/adr/0037-two-execution-runtimes.md)). A factory-managed turn uses
  its bundled phase package. Drafting and brainstorming sessions have no tools.
- External writes require owner intent. Persist before notifying. Use request receipts
  and the relevant effect ledger; reserve, perform, then confirm. Reconcile uncertain
  outcomes rather than blindly retrying. Merge only on explicit owner confirmation.
- Advance runs through the engine and record state and lifecycle activity atomically.
  Do not publish uncommitted events. Do not put secrets, prompts, transcripts or
  personal data into logs, events, fixtures, snapshots or test output.
- Keep credentials in the vault. Fence untrusted agent input and neutralize platform
  text. Use the owning module's operations to change its tables.
- For a schema change, edit the slice's schema file **and** append a timestamped migration,
  as described in [Change the schema](docs/architecture/database.md#change-the-schema).
  Never edit a merged migration.
- Keep exact dependency and protocol pins. A new framework, database, service or
  trust boundary needs an ADR. Use Bash for repository automation.

## Commands

Use the Node and npm versions in [package.json](package.json). Follow
[local setup](CONTRIBUTING.md#work-locally) and [the check matrix](CONTRIBUTING.md#choose-the-checks).
Use synthetic data. [Live proofs](docs/live-proofs.md) are separate and can
trigger external writes; never run them as routine checks.

## Before submitting

- Keep the PR focused. Colocate behavior tests with the changed code. Preserve the
  separate 95% lines, statements, functions and branches gates for server/shared and UI.
  Check the [container allowlist](.containerignore) when a build input outside `src/` changes.
- For behavior or structure changes, update the overview, ADR index and affected
  [Mermaid diagrams](docs/architecture/diagrams/README.md). Add new terms to the glossary.
- Document what the code does. For design disputes, an accepted ADR outranks a proposal
  or plan. Do not rewrite an accepted Decision section. Follow [ADR 0000](docs/adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md)
  for amendments and supersession; stop and raise an `adr-conflict` issue for conflicting
  accepted decisions that do not name one another.
- Use an imperative PR title. Explain what changed, why, which ADRs it touches and
  the commands and results. Call out any new proposed decision at the top.
