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

- When this was written, `main` (d690a20) only read both platforms. Today the [repository slice](../../src/server/slices/repositories/) also edits GitHub issues, and its Azure DevOps provider can edit a title and description. No build can connect Azure DevOps: managed setup registers GitHub.com only. The provider reads work items with one WIQL query per project, 20 pages of 100 rows (about 2,000 rows) and then fails with `ACCESS_UNVERIFIED`. It guards an edit with a `System.Rev` test and finds an uncertain edit again by its fields. It cannot create, comment on or close a work item.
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
8. Both connectors map to one model: issue ↔ work item; labels ↔ tags; assignees ↔ Assigned To (one person; a write sends at most one); milestone ↔ iteration; Proposed, In Progress and Resolved ↔ open, Completed ↔ closed, Removed ↔ closed as not planned; sub-issues ↔ child work items; checks and statuses ↔ pull-request statuses and branch policies; `Fixes #n` ↔ a work-item link on the pull request. States map by category, so custom states work, and an unrecognized state is `unknown`, never passed. An Azure DevOps description is HTML: the factory renders Markdown and escapes raw HTML. The factory MUST NOT write `AB#n`. _[proposed]_
9. Each write with a text field MUST carry a reconciliation marker naming its effect and its run or draft: a hidden HTML comment on GitHub, and on Azure DevOps too if spike CN3 shows that it survives there, else a visible footer line. Pull requests are also found by their source branch. _[proposed]_
10. Connectors MUST honour `Retry-After` and rate-limit headers on both platforms. Throttling, including Azure DevOps throttling by throughput units (TSTUs), makes the caller `busy`; it MUST NOT fail a run or an effect. _[proposed]_

### Azure DevOps identity and writes

11. The factory MUST reserve and reconcile Azure DevOps pushes and pull requests through the effect ledger. _[proposed]_
12. The pull request MUST link the run's work item. _[proposed]_
13. The owner connects Azure DevOps with Microsoft Entra delegated sign-in through the device authorization grant: one organization grant per organization, its refresh token in the vault, access tokens for the Azure DevOps resource. The factory MUST NOT use personal access tokens or service principals. [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) (proposed) settles identity as a whole. _[proposed]_
14. The owner provides the Entra application the device flow uses (a public client) by entering its client ID in Settings; without it, connecting Azure DevOps is unavailable with `ENTRA_CLIENT_MISSING`. _[proposed]_
15. Before each push the factory MUST check the run, branch and expected head. It MUST keep short-lived Entra access tokens in memory for the authorized operation and outside the agent session. _[proposed]_
16. **Accepted risk (proposed):** that token carries the owner's full Azure DevOps access until it expires and can't be revoked early. Mitigations: one token per push, the push guard (session branch only, never a force-push), its short life, and an audit record of every issuance. _[proposed]_

### Azure Boards and Azure Repos behavior

17. An Azure DevOps work item's key MUST be its organization and ID. Project and repository names are not immutable identity. A repository connection supplies the run target and an optional project and Area Path discovery scope; a work item is not owned by one Git repository. _[proposed]_
18. Discovery MUST read open items and items closed within a window (initially 90 days) in separate, deterministic, bounded WIQL queries. It MUST escape WIQL literals and validate types and paths against the project's process metadata. Each result MUST say whether it is complete or partial, and carry its scope, query version, observation time, window and limit reason. A cap, deadline, throttle or concurrent change MUST NOT be reported as complete. An omitted item MUST NOT mean deleted, closed, access lost or marker absent: the factory keeps its known state until a direct read updates it, and labels stale or out-of-window rows. Admission, detail views and reconciliation read the item directly. The factory invents no WIQL continuation token; a checkpoint carries the scope and query version and restarts if either changes. Area Path is a filter, not authorization, and changing a default never retargets a run, an effect or a pinned job. _[proposed]_
19. Repository scopes may overlap. The factory MUST keep one native item, with per-repository membership and run targets, so an edit from either view updates the same item and the portal shows which repository a run changes and other active runs on it. The one active run per repository and work item stays; there is no organization-wide limit and no "first repository owns it" rule. Runs in different repositories have their own branches, pull requests and effects, and shared work-item mutations serialize and reconcile on native identity and revision. _[proposed]_
20. Create, edit, comment and close MUST go through the effect ledger with owner intent. They use revision preconditions, and take process-required fields, valid transitions, Area and Iteration paths and assignment limits from metadata. The connector MUST NOT guess a state named `Done`, drop an unsupported field silently or turn a conflict into success. It persists the target, its revision and the marker before dispatch. A search that is permission-limited or hit its cap yields `unknown`. _[proposed]_
21. The marker (rule 9) MUST end the text, after neutralization, so it is the only live HTML comment in it ([ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) rule 9). Run effects write `<!-- software-factory run=<run-id> subject=<subject> -->` today, and draft and job publications write `<!-- software-factory:<kind>:… -->` forms. A published draft has no run, so its marker names the draft. To find an uncertain write again, the connector MUST search only what the owner's account created since the reservation minus 5 minutes, read at most 3 pages of 100 and treat reaching that limit as `unknown`. A marker in someone else's text never matches. A pull request from the expected branch without the marker is not the factory's, and the owner decides. If a field strips HTML comments, the text ends with a visible line that also names the write, such as `Software Factory · run <run-id> · <subject>`. The connector MUST NOT add a tag per write, because every new tag joins the project's list. GitHub issue publication follows these search rules today; comment and Azure DevOps reconciliation are not built. _[proposed]_

    After an unknown outcome, the connector confirms or looks for each write like this:
    - a created work item: its ID and URL; look for the marker among the owner's items since the reservation;
    - an edit: the new revision; look at the fields;
    - a comment: its ID; look for the marker among comments since the reservation;
    - a branch push, never forced: the remote head is the commit; the same SHA means found, no branch means absent, another SHA means unknown;
    - a draft pull request: its number and URL; look for pull requests from the source branch with the marker;
    - a work-item link, if it is a separate write: the link; if it already exists, confirm without writing.
22. Connector failures MUST map to these classes, which fix what happens to the write. Codes are illustrative until the API spec fixes them. _[proposed]_
    - `RATE_LIMITED`: throttled. The write stays reserved and the caller is busy until `Retry-After` (at least 1 second), else until the rate budgets of [ADR 0020](0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) say.
    - `GRANT_EXPIRED`, `GRANT_REVOKED`: no token. The write stays reserved and the run goes to `needs_auth`.
    - `ACCESS_DENIED`: a permission is missing. The write is `failed` and needs attention, naming the permission.
    - `NOT_FOUND`: gone, or a redirect, which is never followed. `failed`, needs attention.
    - `VALIDATION`: the platform refused the input. `failed`, with the platform's reason.
    - `CONFLICT`: the revision moved, or the branch or pull request exists. The write is not repeated; look for it, and what is ours is confirmed while anything else needs attention.
    - `UNAVAILABLE`: a network failure or 5xx before sending. The write stays reserved; retry with backoff.
    - `UNCERTAIN`: maybe received (a timeout or reset after sending, or a 5xx answer to a write). The write is `uncertain`; look for it first, and `unknown` means `needs_recovery`.

    A push that the platform rejects (branch policy, missing permission, moved branch) is `failed` with its reason, not `uncertain`.
23. An Azure DevOps pull request MUST be created as a draft and linked to the run's work item through the pull request, never with `AB#n`; a link that is a separate write is reconciled like any other. File previews MUST bind to the head, and ancestry and diff MUST be complete. Checks are statuses and policy evaluations. Every enabled blocking policy counts, including build and reviewer policies at the current iteration and head, and missing or stale evidence is not green. Active, completed and abandoned read as open, merged and closed. Completion needs explicit owner confirmation, MUST bind to the reviewed source head, MUST keep policy enforcement and MUST NOT request bypass permissions. An accepted completion request is not yet a merged pull request, so the engine reconciles its final state. _[proposed]_
24. Local guards and the authoritative post-push validation MUST protect Azure Pipelines definitions as GitHub's workflow paths are protected. The conventional paths (`azure-pipelines.yml`, `.azure-pipelines/**`, `.azuredevops/**`) are a baseline only, because a pipeline can use other YAML paths and templates. The factory MUST discover and protect the repository's pipeline definitions and the protected files they reference, or return an explicit inability to validate. An incomplete policy or pipeline inventory is a precondition failure, and a fixed list of file names MUST NOT be presented as complete protection. _[proposed]_
25. Azure Repos documentation indexing MUST keep the bounds GitHub's indexer has: 250 files, 256 KiB per file, 2 MiB decoded in total, depth 8, 2,000 inspected tree entries and 512 requests, plus the network, deadline and excerpt bounds. It indexes immutable commits under the supported documentation roots and reports incomplete indexing. Retrieved text stays untrusted, fenced prompt input. _[proposed]_
26. The connector MUST declare what each operation needs and report the missing permission. Azure DevOps: read code, work items and pull requests; Contribute and Create branch on the repository; Contribute to pull requests; Edit work items in the area. GitHub App: read and write for Contents, Issues, Pull requests and Actions; read for Checks, Commit statuses and Metadata. The [runtime matrix](../architecture/runtime-capability-matrix.md#admission-and-defaults) says what each runtime checks. _[proposed]_

## Considered options

- **One generic "git host" abstraction.** Rejected: the platforms differ in work items, links and checks.
- **Azure DevOps on GitHub-managed.** Impossible: the Copilot cloud agent works only on GitHub (ADR 0037).
- **Personal access tokens.** Rejected: long-lived secrets the owner manages by hand.
- **A service principal or managed identity.** Rejected: writes must be the owner's (ADR 0011).
- **Rely on token rotation to cut access.** Rejected for Azure DevOps: a refresh does not end the previous Entra token.
- **Authorization code with PKCE.** Kept for native desktop sign-in only ([ADR 0033](0033-enterprise-repository-connectors.md) rule 4).
- **A tag on every write to find it again.** Rejected: each new tag joins the project's tag list (rule 21).
- **A fixed list of Azure Pipelines file names to protect.** Rejected: a pipeline can use other YAML paths and templates, so the list would look complete and not be (rule 24).
- **Let the first connected repository own an Azure Boards item that several repositories show.** Rejected: it gives arbitrary ownership and hides the other repositories' runs (rule 19).

## Consequences

- **Good:** Azure DevOps gets writes and runs with the same effect ledger, events and portal as GitHub; drafts publish on both platforms; one contract test suite covers both connectors.
- **Good:** refresh tokens stay in the vault; the connector uses short-lived access tokens.
- **Cost:** a lossy mapping (one assignee, milestones versus iterations, states per process). The portal shows platform fields through capabilities.
- **Cost:** the owner registers an Entra application; tenants that restrict user consent need an administrator (assumption, spike CN2).
- **Risk:** rule 16's accepted risk. Conditional Access may block the device flow (spike CN2). Entra tokens for git on Azure Repos and marker survival are assumptions until spikes CN1 and CN3 pass; a failed spike blocks merging what depends on it (ADR 0011 rule 5).
- **Amends** ADR 0005 point 5 by proposing a connector for Azure DevOps.
- **State:** rules 17 to 26 are not built for Azure DevOps (Context says what its provider does today). GitHub issue publication already follows rule 21's search rules.
- **Follow-ups:** connector contract tests, authorization ([ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) and [ADR 0033](0033-enterprise-repository-connectors.md)), and these spikes. Run them on a disposable organization and repository; a failed spike blocks merging what depends on it.
  - **CN1, Entra token for git:** a clone and a new-branch push work with a device-flow token from the image and the Windows desktop host. Record whether git takes Basic (and the username) or bearer. Nothing stores the token.
  - **CN2, device flow and grant:** a public client completes the flow with the scopes `499b84ac-1321-427f-aa17-267ca6975798/.default`, `offline_access`, `openid`, `profile` and `email`. Record token lifetimes, what each refresh returns, whether the old refresh token still works, the ID-token claims, whether the tenant is known before sign-in, whether one token reaches all projects, the API hosts, the permissions of an account that is not an administrator, and Conditional Access or consent refusals. Check that 20 refreshes in 10 minutes are accepted.
  - **CN3, markers:** an HTML comment survives creation, a web edit and an API read in a work-item description and comment, and in a pull-request description and thread. WIQL finds the item by creator, creation time and title. The visible footer works as a fallback.
  - **CN4, types per process:** on Basic, Agile, Scrum, CMMI and one inherited process, the connector reads the types, states and categories, and IDs are unique across projects.
  - **CN5, pull requests:** one request creates a draft with a work-item link. State, statuses and policy evaluations are readable with an Entra token. Measure the description limit.
  - **CN6, throttling:** record the codes and headers and map them to `RATE_LIMITED`.
  - **CN7, GitHub push:** a push works with the owner's token. Record the permissions it needs, including for workflow files.

## Diagrams

[S2 · Connect and Sync](../architecture/diagrams/s2-connect-a-repository-and-sync.md)

## Amendments

- 2026-12-17, proposed [ADR 0033](0033-enterprise-repository-connectors.md): profiles and linked
  principals replace the organization grant in rule 13 and the instance client ID in rule 14. Native
  desktop sign-in may use PKCE; hosted sign-in may not. Resolved work items stay open (rule 8).
- 2026-12-17, proposed [ADR 0034](0034-classic-git-local-repositories.md) adds Classic Git.
- 2026-12-25: the enterprise connector design that carried this record over was retired. Its
  Azure Boards, write, pull-request and spike content is now rules 17 to 26 and the follow-ups
  above, and [ADR 0033](0033-enterprise-repository-connectors.md) holds the rest. The port of rule 5
  is built as a connection-bound handle of cohesive interfaces (ADR 0033 rule 13); rule 5 lists
  the operations, not the shape.

## References

- [Enterprise and Azure DevOps connectors design as of 25 December 2026](https://github.com/arolariu/software-factory/blob/f3da50ef751043164c1b377038885d484baf1171/docs/superpowers/specs/2026-12-17-repo-connectors-ghe-azure-devops-design.md), which carried over the [original design](https://github.com/arolariu/software-factory/blob/a87f8565f26feeb97c33f5b6bf5a3583f12ef514/docs/superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md) · [Run engine](../architecture/run-engine.md)
- [ADR 0005](0005-how-the-parts-connect.md) · [ADR 0037](0037-two-execution-runtimes.md) · [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) · [ADR 0012](0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [ADR 0030](0030-factory-managed-local-sdk-orchestrator.md) · [ADR 0014](0014-work-items-are-drafted-offline-and-published-through-the-connector.md) · [ADR 0020](0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) · [ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
- [Runtime capability matrix](../architecture/runtime-capability-matrix.md) · [Glossary](../../GLOSSARY.md)
