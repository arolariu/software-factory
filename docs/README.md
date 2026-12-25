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
| Update or release a version | [Update the app](operations.md#update-the-app) · [Release a version](operations.md#release-a-version) · [Desktop update](architecture/diagrams/s16-update-the-desktop-app.md) · [ADR 0041](adr/0041-releases-and-updates-from-github.md) |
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

The [ADR register](adr/README.md) lists accepted policy, proposals with what is built, and retired
records. A proposal that describes open work says so there, and its record holds the whole design.
[Issue decisions](adr/issue-decisions.md) keep the reasons behind completed runs.

## Keep this collection small

- Put what the code does today in the guides, and why in an [ADR](adr/README.md). There is no folder
  for designs and plans: a design the owner has not decided is a proposed ADR, and a plan lives in
  the pull request that ships it ([ADR 0000](adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md#amendments)).
- When work ships, move what lasts into the guides. When a record is superseded, move it to the
  register's [Retired](adr/README.md#retired) table.
- Git history keeps every earlier design and plan. Browse the trees of
  [21 December](https://github.com/arolariu/software-factory/tree/eec6606ef2e7887cc8785803c2f3680f5182f7f1/docs/superpowers),
  [24 December](https://github.com/arolariu/software-factory/tree/a2d48cb36c82184b11f843b60a8f60880dce4b90/docs/superpowers)
  and [25 December 2026](https://github.com/arolariu/software-factory/tree/f3da50ef751043164c1b377038885d484baf1171/docs/superpowers),
  or run `git log -- docs/superpowers/`.
- The packages in [agents/](../agents/) are build inputs, not documentation.
