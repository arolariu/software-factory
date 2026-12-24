# Software Factory documentation

- **Running a factory?** Start with the [quick start](../README.md#quick-start), then the
  [operations guide](operations.md).
- **Changing the code?** Start with [contributing](../CONTRIBUTING.md) and the
  [architecture overview](architecture/README.md).
- **Unsure what a word means?** The [glossary](../GLOSSARY.md) separates a run, a session, a pass and a job.

## Operate a factory

| I want to… | Read |
|---|---|
| Deploy it | [Linux container](operations.md#linux-container) · [Desktop](operations.md#desktop) |
| Upgrade, back up or restore it | [Upgrade or roll back](operations.md#upgrade-or-roll-back) · [Files and backups](architecture/data-model.md#files-and-backups) |
| Connect a repository | [GitHub.com and Sync](operations.md#repository-sync) · [Classic Git](operations.md#classic-git) |
| Choose where the work runs | [Runtime matrix](architecture/runtime-capability-matrix.md) |
| Shape an idea before creating an issue | [Brainstorm a work item](operations.md#brainstorm-a-work-item) |
| Supervise runs and jobs | [Run settings and evidence](operations.md#run-settings-and-evidence) · [Jobs](architecture/README.md#schedule-a-job) |
| Manage agents, skills, plugins and MCP servers | [Customizations](operations.md#customizations) |
| Fix a problem | [Support](../SUPPORT.md) · [Recover from a problem](operations.md#recover-from-a-problem) · [Telemetry](telemetry.md) |
| Report a security problem | [Security policy](../SECURITY.md) |

## Understand the code

These guides describe what the code does today. Follow their source links for exact values, limits and
schemas.

| Topic | Read |
|---|---|
| The whole system | [Architecture overview](architecture/README.md) · [Diagrams](architecture/diagrams/README.md) |
| Runs | [Run engine](architecture/run-engine.md) · [Runtime matrix](architecture/runtime-capability-matrix.md) · [GitHub-managed](architecture/diagrams/s5-github-managed-run.md) and [factory-managed](architecture/diagrams/s6-factory-managed-run.md) sequences |
| Data | [Database guide](architecture/database.md): tables and schema changes · [Data model](architecture/data-model.md): how the data behaves · [Artifact branch](architecture/data-model.md#artifact-branch) |
| Trust | [Threat model](architecture/threat-model.md) · [Trust boundaries](architecture/diagrams/t1-trust-boundaries-and-data-flows.md) |
| Observability | [Telemetry](telemetry.md) · [Live activity](architecture/diagrams/s3-poll-event-log-live-update.md) |
| Portal design | [Product brief](../PRODUCT.md) · [Design system](../DESIGN.md) · [Page briefs](../.impeccable/surfaces/portal.md) |
| Checks against real services | [Live proofs](live-proofs.md) and what they write |

## Decisions and open work

The [ADR register](adr/README.md) lists accepted policy, proposals and retired records.
[Issue decisions](adr/issue-decisions.md) keep the reasons behind completed runs.

The designs below are open. They are not a feature list or a release schedule.

| Design | State | Decision |
|---|---|---|
| [Enterprise and Azure DevOps connectors](superpowers/specs/2026-12-17-repo-connectors-ghe-azure-devops-design.md) | Approved and started ([plan](superpowers/plans/2026-12-17-repo-connectors-ghe-azure-devops.md)) | [ADR 0033](adr/0033-enterprise-repository-connectors.md) |
| [SQLite data layer](superpowers/specs/2026-12-24-sqlite-data-layer-design.md) | Approved; the first of four pull requests is merged | [ADR 0038](adr/0038-one-schema-and-upgrades-from-v56.md) |
| [Checking stored JSON](superpowers/specs/2026-12-22-type-consolidation-design.md) | Approved; it is the last part of the SQLite data layer | [ADR 0032](adr/0032-vertical-slice-architecture-across-shared-server-and-web.md) |
| [Routes that are secure by default](superpowers/specs/2026-12-24-route-access-design.md) | Access levels built; headers and host check to come ([plan](superpowers/plans/2026-12-24-route-access.md)) | [ADR 0023](adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) |
| [One stream for every change](superpowers/specs/2026-11-29-events-and-live-updates-design.md) | Proposed | [ADR 0020](adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) |
| [One approval and short-lived tokens](superpowers/specs/2026-11-29-identity-and-tokens-design.md) | Proposed | [ADR 0022](adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) |
| [Coverage at 99%](superpowers/plans/2026-12-12-coverage-to-99.md) | Proposed | [ADR 0025](adr/0025-pull-requests-run-tests-coverage-and-a-build.md) |

## Keep this collection small

- Put what the code does today in the guides, and why in an [ADR](adr/README.md). Open designs and plans go in
  `superpowers/`, with a date.
- When a design ships, move what lasts into the guides and delete the design and its plan. When a record is
  superseded, move it to the register's [Retired](adr/README.md#retired) table.
- Git history keeps every shipped design. Browse the trees of
  [21 December](https://github.com/arolariu/software-factory/tree/eec6606ef2e7887cc8785803c2f3680f5182f7f1/docs/superpowers)
  and [24 December 2026](https://github.com/arolariu/software-factory/tree/a2d48cb36c82184b11f843b60a8f60880dce4b90/docs/superpowers),
  or run `git log -- docs/superpowers/`.
- The packages in [agents/](../agents/) are build inputs, not documentation.
