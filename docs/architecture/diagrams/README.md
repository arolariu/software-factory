# Diagrams

Every diagram the design uses, drafted or planned. The rules are in [ADR 0000](../../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md): Mermaid in Markdown, one diagram per file named `<id>-<slug>.md`, planned parts dashed or dotted, Excalidraw for overview art only.

## What a diagram file holds

1. `# <ID> · <Title>`
2. **Question it answers**, in one sentence.
3. The Mermaid block.
4. A legend whenever colour or line style carries meaning.
5. Notes: what the picture can't show, and what is still open.
6. Sources: the ADRs and specs it illustrates.

C4 colours: person `#08427b`; part of the Software Factory product `#1168bd`; outside system `#6b6b6b`. A dashed border or a dotted arrow means planned. Swimlanes are Mermaid flowcharts with one subgraph per lane and numbered steps; state machines use `stateDiagram-v2`; the data model uses `erDiagram`.

## Index

| ID | Diagram | Question it answers | Mermaid type | Wave | Status | Illustrates |
|---|---|---|---|---|---|---|
| C1 | [System context](c1-system-context.md) | Who uses the factory, and which outside systems do the factory and its runners talk to? | flowchart | 1 | drafted | ADRs 0010, 0011 |
| C2 | [Containers](c2-containers.md) | Which processes and stores make up the factory and the runner, and how do they talk? | flowchart | 1 | drafted | ADRs 0002–0004, 0007, 0008, 0010 |
| C3a | Factory server components | Which module inside the server owns what, and which ports connect them? | flowchart | 3 | planned | ADRs 0003, 0018, 0020 |
| C3b | [Runner components](c3b-runner-components.md) | What runs inside the runner, from the link client to the container driver? | flowchart | 2 | drafted | ADR 0007 and its amendments; ADRs 0016, 0017 |
| D1 | [Deployment and runner topologies](d1-deployment-and-runner-topologies.md) | Where does each part run in hosted, desktop and local mode, and how does a runner reach the factory on the same host, the same network or remotely? | flowchart | 2 | drafted | ADR 0008 and its amendment; ADR 0019 (planned) |
| U1 | [Actors and use cases](u1-actors-and-use-cases.md) | Who does what with the factory? | flowchart | 1 | drafted | ADRs 0010, 0011 |
| S1 | Sign in, claim and grants | How does the owner claim an instance and grant sign-in, repository and Copilot access? | sequence | 3 | planned | ADR 0022 |
| S2 | Connect a repository and sync | How does a repository on GitHub or Azure DevOps get into the factory and stay fresh? | sequence | 3 | planned | ADRs 0015, 0020 |
| S3 | Poll, event log, live update | How does a change on a platform reach an open portal tab? | sequence | 3 | planned | ADR 0020 |
| S4 | [Draft and publish a work item](s4-draft-and-publish-a-work-item.md) | How do an offline session and the owner write a work item, and how does **Create** publish it? | sequence | 2 | drafted | ADRs 0014, 0015 |
| S5 | [GitHub-managed run](s5-github-managed-run.md) | How does a run go from issue to plan PR, approval, implementation, Copilot code review and fix rounds? | sequence | 2 | drafted | ADR 0012 |
| S6 | [Factory-managed run](s6-factory-managed-run.md) | How does a local session change files in a task workspace, and how does the factory turn that into a PR? | sequence | 2 | drafted | ADR 0013 |
| S7 | [Pair a runner](s7-pair-a-runner.md) | How does pairing work on the same host, on the same network and remotely? | sequence | 2 | drafted | ADR 0008 and its amendment |
| S8 | BYOC run | How do leases, the planner, implementers and the reviewer move a BYOC run to draft PRs? | sequence | 3 | planned | ADR 0019 |
| S9 | [MCP tool call](s9-mcp-tool-call.md) | How does a BYOC session's tool call travel through the runner, the link and the factory gateway to an MCP server and back? | sequence | 2 | drafted | ADR 0017 |
| S10 | Needs you | How do approvals, questions and steering reach the owner, and get back to the agent, on each runtime? | sequence | 3 | planned | ADR 0018 |
| S11 | Stop and recovery | What happens on a stop, a factory crash and a restart, so nothing is lost or done twice? | sequence | 3 | planned | ADRs 0018, 0021 |
| S12 | Token lifecycle | How are tokens issued, refreshed, rotated and revoked for the factory, runners and sessions? | sequence | 3 | planned | ADRs 0009, 0022 |
| L1 | [Issue to PR, GitHub-managed](l1-issue-to-pr-github-managed.md) | Who acts at each step: owner, factory, GitHub, Copilot? | flowchart (lanes) | 2 | drafted | ADR 0012 |
| L2 | [Issue to PR, factory-managed](l2-issue-to-pr-factory-managed.md) | Who acts at each step: owner, factory, local session, platform? | flowchart (lanes) | 2 | drafted | ADR 0013 |
| L3 | Issue to PRs, BYOC | Who acts at each step: owner, factory, runner, sessions, platform? | flowchart (lanes) | 3 | planned | ADR 0019 |
| L4 | [Draft to published work item](l4-draft-to-published-work-item.md) | Who acts at each step of drafting and publishing? | flowchart (lanes) | 2 | drafted | ADR 0014 |
| L5 | [Plugin install to session](l5-plugin-install-to-session.md) | How does a plugin installed in the portal reach a BYOC session's Copilot home and the gateway? | flowchart (lanes) | 2 | drafted | ADR 0016 |
| M1 | Run states | Which states can a run be in on any runtime, and what moves it? | stateDiagram-v2 | 3 | planned | ADR 0018 |
| M2 | [GitHub agent-task states](m2-github-agent-task-states.md) | How do GitHub's agent-task states map to run states? | stateDiagram-v2 | 2 | drafted | ADR 0012 |
| M3 | [Draft states](m3-draft-states.md) | Which states does a draft pass through, up to published? | stateDiagram-v2 | 2 | drafted | ADR 0014 |
| M4 | [Runner and lease states](m4-runner-and-lease-states.md) | How do runners and leases move between paired, online, offered, working, parked and lapsed? | stateDiagram-v2 | 2 | drafted | ADRs 0007–0009; ADR 0019 (planned) |
| M5 | [Customization versions](m5-customization-versions.md) | How do skill, plugin and MCP server versions move from imported to pinned to archived? | stateDiagram-v2 | 2 | drafted | ADRs 0016, 0017 |
| M6 | Effect ledger entry | How does one external write move from reserved to confirmed, or to needs_recovery? | stateDiagram-v2 | 3 | planned | ADR 0018 |
| E1 | Data model | Which tables exist, which module owns each, and how do they relate? | erDiagram | 3 | planned | ADR 0021 |
| T1 | Trust boundaries and data flows | Where are the trust boundaries, and which data and tokens cross each one? | flowchart | 3 | planned | ADR 0023 |
| X1 | Portal sitemap | Which pages exist, and how do they link? | flowchart | 3 | planned | PR #20 and its amendment |

Totals: 32 diagrams. Wave 1: 3 drafted. Wave 2: 15 drafted. Wave 3: 14 planned.

## Excalidraw overview art

The older diagram sets stay as overview art ([architecture overview, §12](../README.md#12-existing-diagram-sets)). Where they disagree with a diagram here, this folder wins.
