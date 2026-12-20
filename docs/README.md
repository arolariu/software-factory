# Software Factory documentation

Start with the [quick start](../README.md#quick-start) to run a factory. For terminology, use
the [glossary](../GLOSSARY.md). The [product brief](../PRODUCT.md) and
[design system](../DESIGN.md) describe who the portal is for and how it should feel.

## Run, diagnose and contribute

- [Brainstorm a work item](operations.md#brainstorm-a-work-item): find sessions,
  steer the discussion, recover interrupted drafts and approve one version.
- [Operations](operations.md): deploy a container, build the desktop app, configure
  GitHub access, pair a runner and recover an instance.
- [Troubleshooting](../SUPPORT.md) · [Telemetry](telemetry.md) · [Security and private reporting](../SECURITY.md)
- [Contributing and tests](../CONTRIBUTING.md) · [Agent instructions](../AGENTS.md) ·
  [Development proofs](live-proofs.md)

## Understand the implementation

| Question | Start here |
|---|---|
| What runs where, and which module owns it? | [Architecture and source map](architecture/README.md) · [Diagrams](architecture/diagrams/README.md) |
| Which mode can I start, and what access does it need? | [Runtime capability matrix](architecture/runtime-capability-matrix.md) |
| What happens after I start a run? | [GitHub-managed](architecture/diagrams/s5-github-managed-run.md) · [Factory-managed](architecture/diagrams/s6-factory-managed-run.md) · [BYOC](architecture/diagrams/s8-byoc-run.md) · [Run engine](superpowers/specs/2026-11-29-run-engine-design.md) |
| What is stored locally or published to a repository? | [Data model, backups and migrations](architecture/data-model.md) · [Trust boundaries](architecture/diagrams/t1-trust-boundaries-and-data-flows.md) |
| Why was it designed this way? | [Architecture decision records](adr/README.md) · [Decisions from completed issue runs](adr/issue-decisions.md) |

## Design references

The dated documents capture intent and alternatives, **not a feature list or setup
instructions**. A design can have owner approval without its corresponding ADR being
accepted. Check today's behavior in the implementation references above.

| Area | Detailed designs |
|---|---|
| Issues | [Brainstorming workspace and round recovery](superpowers/specs/2026-12-20-brainstorming-workspace-design.md) · [Proposed ADR 0035](adr/0035-work-item-brainstorms-use-a-private-message-board.md) |
| Runs | [Runtime contract](superpowers/specs/2026-11-29-runtime-contract-design.md) · [Instruction and document schemas](superpowers/specs/2026-12-07-github-managed-instruction-schemas-design.md) · [Local orchestration](superpowers/specs/2026-12-10-factory-managed-runtime-parity-design.md) · [BYOC runtime integration](superpowers/specs/2026-12-13-byoc-runtime-integration-design.md) · [Bundled packages](superpowers/specs/2026-12-13-factory-default-agent-runtime-wiring-design.md) |
| Observation | [Run activity](superpowers/specs/2026-12-13-unified-run-activity-design.md) · [Insights](superpowers/specs/2026-12-12-insights-infographic-overhaul-design.md) |
| Repository-backed storage | [Metadata sync and ownership](superpowers/specs/2026-12-10-branch-metadata-sync-design.md) · [Scheduled jobs](superpowers/specs/2026-12-10-scheduled-jobs-artifact-branch-design.md) |
| Runner and stores | [Runner distribution](superpowers/specs/2026-12-10-byoc-runner-distribution-and-ui-design.md) · [Pairing and gateway](superpowers/specs/2026-12-10-factory-byoc-pairing-and-gateway-design.md) · [Plugins portal](superpowers/specs/2026-12-13-plugins-portal-and-store-design.md) · [Factory MCP gateway](superpowers/specs/2026-11-29-factory-mcp-gateway-design.md) |

### Open design work

- [Threat model](architecture/threat-model.md), [identity and grants](superpowers/specs/2026-11-29-identity-and-tokens-design.md),
  [connectors and Azure DevOps](superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md),
  [persistent drafting](superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md)
  and [factory-wide events](superpowers/specs/2026-11-29-events-and-live-updates-design.md).
- Beyond v1 single-PR BYOC runs (live): [multi-PR BYOC swarm and session parking](superpowers/specs/2026-11-29-byoc-runs-and-dispatch-design.md),
  [runner architecture extensions](superpowers/specs/2026-11-29-byoc-runner-design.md),
  [loadout refinements](superpowers/specs/2026-11-29-plugins-and-loadouts-design.md) and
  local stdio MCP sandboxing (`SANDBOX_UNAVAILABLE` until ADR 0023 proof passes).
- Raising coverage to 99%: [proposal](superpowers/specs/2026-12-12-coverage-to-99-design.md)
  and [unfinished plan](superpowers/plans/2026-12-12-coverage-to-99.md). The current
  [server](../vitest.config.ts) and [portal](../vitest.ui.config.ts) gates are 95%.

Background research: [provider authentication](superpowers/research/2026-11-27-interactive-management-plane.md)
and [operations UI patterns](superpowers/research/2026-11-28-agent-factory-ui-benchmark.md).
Use Git history for earlier iterations, completed checklists and generated review files.
