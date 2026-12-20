# Architecture diagrams

Start with [C1](c1-system-context.md) for who talks to whom or the
[architecture overview](../README.md) for a tour of the code. Each diagram is one
Mermaid block. Keep the source here rather than committing a second rendered copy
([ADR 0000](../../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md)).

## Current system

| Follow | Views |
|---|---|
| Process boundaries | [C1 · Context](c1-system-context.md) · [C2 · Processes](c2-containers.md) · [D1 · Deployment](d1-deployment-and-runner-topologies.md) |
| Components | [C3a · Server](c3a-factory-server-components.md) · [C3b · Runner](c3b-runner-components.md) |
| Portal | [X1 · Sitemap](x1-portal-sitemap.md) · [S1 · Claim and grants](s1-sign-in-claim-and-grants.md) · [S2 · Connect and Sync](s2-connect-a-repository-and-sync.md) |
| Work items | [S4 · Draft or brainstorm an issue](s4-draft-and-publish-a-work-item.md) · [M3 · Brainstorm states](m3-draft-states.md) |
| From issue to PR | [S5 · GitHub-managed](s5-github-managed-run.md) · [S6 · Factory-managed](s6-factory-managed-run.md) · [S8 · BYOC run](s8-byoc-run.md) |
| Classic Git | [S2 · Approve a repository](s2-connect-a-repository-and-sync.md) · [S6 · Clone and merge](s6-factory-managed-run.md) · [S13 · Save history](s13-artifact-sync.md) · [S14 · Recover or retire](s14-run-takeover.md) |
| Run progress | [M1 · Run states](m1-run-states.md) · [M2 · GitHub agent tasks](m2-github-agent-task-states.md) · [M4 · Runner and lease states](m4-runner-and-lease-states.md) · [S3 · Live activity](s3-poll-event-log-live-update.md) |
| Decisions and recovery | [S10 · Owner actions](s10-needs-you.md) · [S11 · Stop and restart](s11-stop-and-recovery.md) · [M6 · Effects](m6-effect-ledger-entry.md) |
| Runner and BYOC customizations | [S7 · Pair and authorize](s7-pair-a-runner.md) · [L5 · Plugin delivery](l5-plugin-install-to-session.md) · [S9 · MCP call](s9-mcp-tool-call.md) |
| Multiple installations | [S13 · Metadata sync](s13-artifact-sync.md) · [S14 · Run takeover](s14-run-takeover.md) · [S15 · Scheduled job claims](s15-job-claims.md) |
| Data | [E1 · Core tables](e1-data-model.md) · [T1 · Trust boundaries](t1-trust-boundaries-and-data-flows.md) · [T2 · Telemetry](t2-telemetry-flow.md) |

## Proposed interactions

These views show design intent beyond today's shipped scope (not extra settings,
endpoints or execution modes).

| Design | Views |
|---|---|
| Persistent drafts and consolidated grants | [M3 · Draft states](m3-draft-states.md) · [S12 · Token lifecycle](s12-token-lifecycle.md) |
| Customization version review states | [M5 · Update review and version pinning](m5-customization-versions.md) |
