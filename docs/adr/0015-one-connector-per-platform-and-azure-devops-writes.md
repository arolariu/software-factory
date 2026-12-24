---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: ["0005 point 5"]
amended_by: ["0033", "0034"]
---

# Each platform has one connector behind one port, and Azure DevOps work is written with the owner's Entra grant

> **Proposal.** [Managed setup](../../src/server/core/composition/management-runtime.ts)
> registers GitHub.com only. The [Azure DevOps provider](../../src/server/slices/repositories/azure-devops.ts)
> does not enable managed connections, publication or runs on that platform.

The factory reaches each platform through a connector behind a common port. Writes use the effect ledger and a marker for reconciliation. This proposal adds Azure DevOps through Microsoft Entra delegated sign-in, with factory-managed execution only.

## Context

- When this was written, `main` (d690a20) only read both platforms. Today the [repository slice](../../src/server/slices/repositories/) also edits GitHub issues, and its Azure DevOps provider can edit a title and description. No build can connect Azure DevOps: managed setup registers GitHub.com only.
- PR #22 writes to GitHub through its own GitHub port, with the effect ledger, hidden markers, rate-limit handling and text neutralization.
- [ADR 0037](0037-two-execution-runtimes.md) restricts GitHub-managed execution to GitHub.com. Azure DevOps authorization and execution remain proposals.
- Drafts (ADR 0014), factory-managed runs (ADR 0030) and GitHub-managed runs (ADR 0012) all need writes.
- Checked 29 November 2026: Microsoft Entra ID supports the OAuth 2.0 device authorization grant. Azure DevOps accepts Entra access tokens for its resource `499b84ac-1321-427f-aa17-267ca6975798`; they last about an hour and can't be revoked early. Work items have types, states in categories (Proposed, In Progress, Resolved, Completed, Removed), tags, Assigned To, Area Path, Iteration Path and parent/child links; pull requests have reviewers, statuses and branch policies. `AB#123` reaches Azure Boards only through the Azure Boards GitHub app.
- `main`'s backend design rules out personal access tokens, ambient CLI sign-in, bot credentials and another account's grant.

## Decision

Tags: _[settled]_ decided by the owner on 29 November 2026 · _[default]_ a default the owner accepted on 29 November 2026 · _[proposed]_ new here, open for the owner's decision.

### Runtimes on Azure DevOps

1. Azure DevOps work MUST use factory-managed execution, subject to connector capabilities and owner authorization. _[proposed]_
2. GitHub-managed MUST answer `unavailable` with `PLATFORM_UNSUPPORTED` on an Azure DevOps repository (reason codes are illustrative until the API spec fixes them). _[settled]_

### One connector per platform

3. Each platform MUST have one connector behind one connector port: read and sync, create and update work items, comment, push branches and open pull requests, pull-request status, git credentials. _[default]_
4. Runtime adapters, the run engine, the drafts module and the sync worker MUST reach a platform's APIs and git remotes only through its connector (`src/server/slices/repo-connectors/`). The GitHub-managed adapter performs its GitHub-only effects with the GitHub connector's client, so tokens, rate limits and redirects are handled in one place. Sign-in stays in the identity module. _[proposed]_
5. The port's operations are `sync`, `getWorkItem`, `createWorkItem`, `updateWorkItem`, `createChildWorkItem`, `linkWorkItems`, `comment`, `openPullRequest`, `getPullRequest` (state, head, checks or policies) and `gitCredentials(purpose)`, plus `pushBranch`, `getBranchHead`, `findEffect`, `checkAccess` and `capabilities`. Today's read-only providers become the read half, and PR #22's GitHub client and generic writes become the GitHub write half. _[proposed]_
6. Every write MUST go through the effect ledger: the caller reserves the effect; the connector performs exactly that write and confirms it by the platform's reference. A connector MUST NOT write on its own, MUST NOT repeat an uncertain write before `findEffect` settles it, and MUST NOT take a search that hit its page bound as proof of absence. _[proposed]_
7. Callers MUST NOT branch on a platform's name; they MAY branch on a connector's declared capabilities. _[proposed]_
8. Both connectors map to one model: issue ↔ work item; labels ↔ tags; assignees ↔ Assigned To (one person); milestone ↔ iteration; Proposed, In Progress and Resolved ↔ open, Completed ↔ closed, Removed ↔ closed as not planned; sub-issues ↔ child work items; checks and statuses ↔ pull-request statuses and branch policies; `Fixes #n` ↔ a work-item link on the pull request. The factory MUST NOT write `AB#n`. _[proposed]_
9. Each write with a text field MUST carry a reconciliation marker naming its effect and its run or draft: a hidden HTML comment on GitHub, and on Azure DevOps too if spike CN3 shows that it survives there, else a visible footer line. Pull requests are also found by their source branch. _[proposed]_
10. Connectors MUST honour `Retry-After` and rate-limit headers on both platforms. Throttling, including Azure DevOps throttling by throughput units (TSTUs), makes the caller `busy`; it MUST NOT fail a run or an effect. _[proposed]_

### Azure DevOps identity and writes

11. The factory MUST reserve and reconcile Azure DevOps pushes and pull requests through the effect ledger. _[proposed]_
12. The pull request MUST link the run's work item. _[proposed]_
13. The owner connects Azure DevOps with Microsoft Entra delegated sign-in through the device authorization grant: one organization grant per organization, its refresh token in the vault, access tokens for the Azure DevOps resource. The factory MUST NOT use personal access tokens or service principals. [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) (proposed) settles identity as a whole. _[proposed]_
14. The owner provides the Entra application the device flow uses (a public client) by entering its client ID in Settings; without it, connecting Azure DevOps is unavailable with `ENTRA_CLIENT_MISSING`. _[proposed]_
15. Before each push the factory MUST check the run, branch and expected head. It MUST keep short-lived Entra access tokens in memory for the authorized operation and outside the agent session. _[proposed]_
16. **Accepted risk (proposed):** that token carries the owner's full Azure DevOps access until it expires and can't be revoked early. Mitigations: one token per push, the push guard (session branch only, never a force-push), its short life, and an audit record of every issuance. _[proposed]_

## Considered options

- **One generic "git host" abstraction.** Rejected: the platforms differ in work items, links and checks.
- **Azure DevOps on GitHub-managed.** Impossible: the Copilot cloud agent works only on GitHub (ADR 0037).
- **Personal access tokens.** Rejected: long-lived secrets the owner manages by hand.
- **A service principal or managed identity.** Rejected: writes must be the owner's (ADR 0011).
- **Rely on token rotation to cut access.** Rejected for Azure DevOps: a refresh does not end the previous Entra token.
- **Authorization code with PKCE.** Kept for native desktop sign-in only ([ADR 0033](0033-enterprise-repository-connectors.md) rule 4).

## Consequences

- **Good:** Azure DevOps gets writes and runs with the same effect ledger, events and portal as GitHub; drafts publish on both platforms; one contract test suite covers both connectors.
- **Good:** refresh tokens stay in the vault; the connector uses short-lived access tokens.
- **Cost:** a lossy mapping (one assignee, milestones versus iterations, states per process). The portal shows platform fields through capabilities.
- **Cost:** the owner registers an Entra application; tenants that restrict user consent need an administrator (assumption, spike CN2).
- **Risk:** rule 16's accepted risk. Conditional Access may block the device flow (spike CN2). Entra tokens for git on Azure Repos and marker survival are assumptions until spikes CN1 and CN3 pass; a failed spike blocks merging what depends on it (ADR 0011 rule 5).
- **Amends** ADR 0005 point 5 by proposing a connector for Azure DevOps.
- **Follow-ups:** connector contract tests, authorization (ADR 0022), and spikes CN1-CN7.

## Diagrams

[S2 · Connect and Sync](../architecture/diagrams/s2-connect-a-repository-and-sync.md)

## Amendments

- 2026-12-17, proposed [ADR 0033](0033-enterprise-repository-connectors.md): profiles and linked
  principals replace the organization grant in rule 13 and the instance client ID in rule 14. Native
  desktop sign-in may use PKCE; hosted sign-in may not. Resolved work items stay open (rule 8).
- 2026-12-17, proposed [ADR 0034](0034-classic-git-local-repositories.md) adds Classic Git.

## References

- [Enterprise and Azure DevOps connectors](../superpowers/specs/2026-12-17-repo-connectors-ghe-azure-devops-design.md), which carries over the [original design](https://github.com/arolariu/software-factory/blob/a87f8565f26feeb97c33f5b6bf5a3583f12ef514/docs/superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md) · [Run engine](../architecture/run-engine.md)
- [ADR 0005](0005-how-the-parts-connect.md) · [ADR 0037](0037-two-execution-runtimes.md) · [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) · [ADR 0012](0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [ADR 0030](0030-factory-managed-local-sdk-orchestrator.md) · [ADR 0014](0014-work-items-are-drafted-offline-and-published-through-the-connector.md)
- [Runtime capability matrix](../architecture/runtime-capability-matrix.md) · [Glossary](../../GLOSSARY.md)
- The assumptions behind this record and their spikes CN1–CN7 are in the [connector design](../superpowers/specs/2026-12-17-repo-connectors-ghe-azure-devops-design.md#15-carried-over-from-the-2026-11-29-design).
