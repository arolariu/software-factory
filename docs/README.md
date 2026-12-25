# Software Factory documentation

**Running a factory?** Start with [local setup](../README.md#quick-start) or the
[operations guide](operations.md). **Changing the code?** Start with
[contributing](../CONTRIBUTING.md) and the [architecture map](architecture/README.md).
The [glossary](../GLOSSARY.md) distinguishes a run, a session, a pass and a job.

## Operate an instance

| I want to… | Read |
|---|---|
| Deploy or upgrade | [Linux container](operations.md#linux-container) · [Desktop](operations.md#desktop) · [Upgrade or roll back](operations.md#upgrade-or-roll-back) · [Backups and recovery](operations.md#recovery-and-backups) |
| Connect GitHub and choose where code runs | [Repository access and Sync](operations.md#repository-sync) · [Runtime requirements](architecture/runtime-capability-matrix.md) |
| Manage owner libraries | [Agents, skills, plugins and MCP servers](operations.md#customizations) · [Version history and listing review](architecture/diagrams/m5-customization-versions.md) |
| Supervise work | [Run settings and evidence](operations.md#run-settings-and-evidence) · [Jobs](architecture/README.md#schedule-a-job) · [Run takeover](architecture/diagrams/s14-run-takeover.md) |
| Diagnose a problem | [Troubleshooting](../SUPPORT.md) · [Telemetry](telemetry.md) · [Report a security concern privately](../SECURITY.md) |
| Brainstorm a work item | [Brainstorming](operations.md#brainstorm-a-work-item): find sessions, steer the discussion, recover interrupted drafts and approve one version |

For general operations, see [Operations](operations.md). For [contributing and
tests](../CONTRIBUTING.md), [agent instructions](../AGENTS.md) and
[development proofs](live-proofs.md), use their dedicated guides.

## Understand the implementation

These guides describe the current code. Follow their source links for exact
wire values, limits and schema definitions.

| Area | Reference |
|---|---|
| Processes and code ownership | [Architecture](architecture/README.md) · [Slice map](architecture/README.md#building-blocks) · [Mermaid diagrams](architecture/diagrams/README.md) |
| Issue runs | [Runtime contract](superpowers/specs/2026-11-29-runtime-contract-design.md) · [Run engine, documents and recovery](superpowers/specs/2026-11-29-run-engine-design.md) · [Live activity](architecture/diagrams/s3-poll-event-log-live-update.md) |
| Execution | [GitHub-managed](architecture/diagrams/s5-github-managed-run.md) · [Factory-managed](architecture/diagrams/s6-factory-managed-run.md) |
| Persistence and trust | [Database guide](architecture/database.md) · [Data model](architecture/data-model.md) · [Artifact branch](architecture/data-model.md#artifact-branch) · [Current trust boundaries](architecture/diagrams/t1-trust-boundaries-and-data-flows.md) |
| Portal UI | [Product brief](../PRODUCT.md) · [Design system](../DESIGN.md) · [Portal surfaces](../.impeccable/surfaces/portal.md) |
| Development | [Local checks](../CONTRIBUTING.md#work-locally) · [Agent instructions](../AGENTS.md) · [Integration proofs and their side effects](live-proofs.md) |

## Decisions and open work

The [ADR register](adr/README.md) separates accepted policy, proposals and
superseded numbers. [Issue decisions](adr/issue-decisions.md) record rationale
from completed runs, not new policy. Implementation does not confer ADR acceptance.

These dated designs capture intent and alternatives, not a feature list, setup
instructions or release schedule. A design can have owner approval without its
corresponding ADR being accepted; check current behavior and ADR status in the
references above.

| Area | Detailed designs |
|---|---|
| Issues | [Brainstorming workspace and round recovery](superpowers/specs/2026-12-20-brainstorming-workspace-design.md) · [Proposed ADR 0035](adr/0035-work-item-brainstorms-use-a-private-message-board.md) |
| Runs | [Runtime contract](superpowers/specs/2026-11-29-runtime-contract-design.md) · [Instruction and document schemas](https://github.com/arolariu/software-factory/blob/e228187ca63431185861c5408e6a2648e1c68736/docs/superpowers/specs/2026-12-07-github-managed-instruction-schemas-design.md) · [Local orchestration](https://github.com/arolariu/software-factory/blob/e228187ca63431185861c5408e6a2648e1c68736/docs/superpowers/specs/2026-12-10-factory-managed-runtime-parity-design.md) · [Execution policy](adr/0037-two-execution-runtimes.md) · [Bundled packages](superpowers/specs/2026-12-13-factory-default-agent-runtime-wiring-design.md) |
| Observation | [Run activity](https://github.com/arolariu/software-factory/blob/e228187ca63431185861c5408e6a2648e1c68736/docs/superpowers/specs/2026-12-13-unified-run-activity-design.md) · [Insights](https://github.com/arolariu/software-factory/blob/e228187ca63431185861c5408e6a2648e1c68736/docs/superpowers/specs/2026-12-12-insights-infographic-overhaul-design.md) |
| Repository-backed storage | [Metadata sync and ownership](https://github.com/arolariu/software-factory/blob/e228187ca63431185861c5408e6a2648e1c68736/docs/superpowers/specs/2026-12-10-branch-metadata-sync-design.md) · [Scheduled jobs](https://github.com/arolariu/software-factory/blob/e228187ca63431185861c5408e6a2648e1c68736/docs/superpowers/specs/2026-12-10-scheduled-jobs-artifact-branch-design.md) |
| Code structure | [Type consolidation: checking stored JSON](superpowers/specs/2026-12-22-type-consolidation-design.md) · [SQLite data layer](superpowers/specs/2026-12-24-sqlite-data-layer-design.md) |
| Owner libraries | [Plugins portal](https://github.com/arolariu/software-factory/blob/e228187ca63431185861c5408e6a2648e1c68736/docs/superpowers/specs/2026-12-13-plugins-portal-and-store-design.md) · [Library and execution boundaries](superpowers/specs/2026-12-21-two-runtime-execution-design.md) |
| Desktop | [Standalone desktop app](superpowers/specs/2026-12-22-desktop-app-design.md) · [ADR 0039](adr/0039-the-server-drives-the-desktop-app.md) |
| Releases and updates | [Update the app](operations.md#update-the-app) · [Release a version](operations.md#release-a-version) · [Design](superpowers/specs/2026-12-25-update-mechanism-design.md) · [ADR 0040](adr/0040-releases-and-updates-from-github.md) · [Desktop update](architecture/diagrams/s16-update-the-desktop-app.md) |

- [Consolidated grants](superpowers/specs/2026-11-29-identity-and-tokens-design.md),
  [Azure DevOps connectors](superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md),
  [persistent drafting](superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md)
  and [factory-wide events](superpowers/specs/2026-11-29-events-and-live-updates-design.md).
- [Threat model and review checklist](architecture/threat-model.md) and the
  [unfinished coverage plan](superpowers/plans/2026-12-12-coverage-to-99.md).

## Maintaining this collection

Keep current instructions in the guides above, rationale in [ADRs](adr/README.md)
and open designs and plans in the dated `superpowers/` directories. When a plan
ships, move its lasting constraints and source links into the relevant guide.
Retire the checklist, not the decision number. Keep executable agent packages
in [agents/](../agents/); they are build inputs, not project documentation.

For the original deployment research, UI studies, completed plans and detailed
designs, browse the [earlier design tree](https://github.com/arolariu/software-factory/tree/eec6606ef2e7887cc8785803c2f3680f5182f7f1/docs/superpowers)
(and the pre-vertical-slice archive at [`e228187c`](https://github.com/arolariu/software-factory/tree/e228187ca63431185861c5408e6a2648e1c68736/docs/superpowers))
or use `git log -- docs/superpowers/` in a full clone.
