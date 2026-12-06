# Diagrams

Every diagram the design uses; all 32 are drafted. The rules are in [ADR 0000](../../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md): Mermaid in Markdown, one diagram per file named `<id>-<slug>.md`, planned parts dashed or dotted, Excalidraw for overview art only.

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
| C3a | [Factory server components](c3a-factory-server-components.md) | Which modules make up the factory server, what does each own, and which ports connect them to each other, the stores and the outside? | flowchart | 3 | drafted | ADRs 0003, 0010, 0018–0021, 0024 |
| C3b | [Runner components](c3b-runner-components.md) | What runs inside the runner, from the link client to the container driver? | flowchart | 2 | drafted | ADR 0007 and its amendments; ADRs 0016, 0017 |
| D1 | [Deployment and runner topologies](d1-deployment-and-runner-topologies.md) | Where does each part run in hosted, desktop and local mode, and how does a runner reach the factory on the same host, the same network or remotely? | flowchart | 2 | drafted | ADR 0008 and its amendment; ADR 0019 (proposed) |
| U1 | [Actors and use cases](u1-actors-and-use-cases.md) | Who does what with the factory? | flowchart | 1 | drafted | ADRs 0010, 0011 |
| S1 | [Sign in, claim and grants](s1-sign-in-claim-and-grants.md) | How does the owner claim a factory and sign in, and which grants do that sign-in and a first connection create? | sequence | 3 | drafted | ADR 0022 |
| S2 | [Connect a repository and sync](s2-connect-a-repository-and-sync.md) | How does a repository on GitHub or Azure DevOps become a connection, get its first sync, and stay fresh through background polls? | sequence | 3 | drafted | ADRs 0015, 0020 |
| S3 | [Poll, event log, live update](s3-poll-event-log-live-update.md) | How does a change on a platform reach an open portal tab, and how does a tab catch up after a dropped connection or a restart? | sequence | 3 | drafted | ADR 0020 |
| S4 | [Draft and publish a work item](s4-draft-and-publish-a-work-item.md) | How do an offline session and the owner write a work item, and how does **Create** publish it? | sequence | 2 | drafted | ADRs 0014, 0015 |
| S5 | [GitHub-managed run](s5-github-managed-run.md) | How does a run go from issue to plan PR, approval, implementation, mention review, native API review fallback and fix rounds? | sequence | 2 | drafted | ADR 0012 |
| S6 | [Factory-managed run](s6-factory-managed-run.md) | How does a local session change files in a task workspace, and how does the factory turn that into a PR? | sequence | 2 | drafted | ADR 0013 |
| S7 | [Pair a runner](s7-pair-a-runner.md) | How does pairing work on the same host, on the same network and remotely? | sequence | 2 | drafted | ADR 0008 and its amendment |
| S8 | [BYOC run](s8-byoc-run.md) | How do leases, the planner, filing, implementers and reviewer rounds move a BYOC run to draft PRs that wait for the owner's merge? | sequence | 3 | drafted | ADR 0019 |
| S9 | [MCP tool call](s9-mcp-tool-call.md) | How does a BYOC session's tool call travel through the runner, the link and the factory gateway to an MCP server and back? | sequence | 2 | drafted | ADR 0017 |
| S10 | [Needs you](s10-needs-you.md) | How do approvals, questions, steering and grant renewals reach the owner, and get back to the agent, on each runtime? | sequence | 3 | drafted | ADR 0018 |
| S11 | [Stop and recovery](s11-stop-and-recovery.md) | What happens on a stop, a factory crash and a restart, so nothing is lost or written twice? | sequence | 3 | drafted | ADRs 0018, 0021 |
| S12 | [Token lifecycle](s12-token-lifecycle.md) | How are tokens issued, refreshed, rotated and revoked for the factory, runners and sessions, and what happens when a refresh fails? | sequence | 3 | drafted | ADRs 0009, 0022 |
| L1 | [Issue to PR, GitHub-managed](l1-issue-to-pr-github-managed.md) | Who acts at each step: owner, factory, GitHub, Copilot? | flowchart (lanes) | 2 | drafted | ADR 0012 |
| L2 | [Issue to PR, factory-managed](l2-issue-to-pr-factory-managed.md) | Who acts at each step: owner, factory, local session, platform? | flowchart (lanes) | 2 | drafted | ADR 0013 |
| L3 | [Issue to PRs, BYOC](l3-issue-to-prs-byoc.md) | Who acts at each step of a BYOC run, from the choice of runner to merged PRs, and where does the factory wait for room? | flowchart (lanes) | 3 | drafted | ADR 0019 |
| L4 | [Draft to published work item](l4-draft-to-published-work-item.md) | Who acts at each step of drafting and publishing? | flowchart (lanes) | 2 | drafted | ADR 0014 |
| L5 | [Plugin install to session](l5-plugin-install-to-session.md) | How does a plugin installed in the portal reach a BYOC session's Copilot home and the gateway? | flowchart (lanes) | 2 | drafted | ADR 0016 |
| M1 | [Run states](m1-run-states.md) | Which states can a run be in on any runtime, and what moves it? | stateDiagram-v2 | 3 | drafted | ADR 0018 |
| M2 | [GitHub agent-task states](m2-github-agent-task-states.md) | How do GitHub's agent-task states map to run states? | stateDiagram-v2 | 2 | drafted | ADR 0012 |
| M3 | [Draft states](m3-draft-states.md) | Which states does a draft pass through, up to published? | stateDiagram-v2 | 2 | drafted | ADR 0014 |
| M4 | [Runner and lease states](m4-runner-and-lease-states.md) | How do runners and leases move between paired, online, offered, working, parked and lapsed? | stateDiagram-v2 | 2 | drafted | ADRs 0007–0009; ADR 0019 (proposed) |
| M5 | [Customization versions](m5-customization-versions.md) | How do skill, plugin and MCP server versions move from imported to pinned to archived? | stateDiagram-v2 | 2 | drafted | ADRs 0016, 0017 |
| M6 | [Effect ledger entry](m6-effect-ledger-entry.md) | How does one external write move from reserved to confirmed, and when do its run or only its piece need recovery? | stateDiagram-v2 | 3 | drafted | ADR 0018 |
| E1 | [Data model](e1-data-model.md) | Which core tables hold the factory's state, which module owns each, and how do they relate? | erDiagram | 3 | drafted | ADR 0021 |
| T1 | [Trust boundaries and data flows](t1-trust-boundaries-and-data-flows.md) | Where are the trust boundaries, and which data and tokens cross each one? | flowchart | 3 | drafted | ADR 0023 |
| X1 | [Portal sitemap](x1-portal-sitemap.md) | Which pages does the portal have, how do they link, and which are new beyond PR #20's design? | flowchart | 3 | drafted | PR #20 and its amendment |

Totals: 32 diagrams. Wave 1: 3 drafted. Wave 2: 15 drafted. Wave 3: 14 drafted.

## Excalidraw overview art

The older diagram sets stay as overview art ([architecture overview, §12](../README.md#12-existing-diagram-sets)). Where they disagree with a diagram here, this folder wins.
