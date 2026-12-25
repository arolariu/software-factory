---
status: accepted
date: 2026-11-29
supersedes: []
superseded_by: []
amends: []
amended_by: ["0026", "0037", "0041"]
---

# Each factory has one owner, and every capability it ships is on

A Software Factory instance belongs to one person, its owner: the GitHub account that claimed it at setup. There are no other users, roles or tenants. Every capability merged to `main` is on for that owner in every deployment: no feature flags, opt-in switches, preview modes or routes "gated until its proof passes". An action can still be unavailable, but only because a real precondition fails, and the portal says which one and how to fix it. "On" doesn't mean automatic: every action that writes outside the factory starts with the owner's click.

## Context

- `main` (d690a20) binds one owner in management mode (an operator setup code, then GitHub's device flow, then the owner's session) and refuses other accounts. ADR 0004 already assumes one instance owner and one server process.
- Capabilities hide behind switches that contradict each other:
  - the Copilot opt-in `FACTORY_COPILOT_ACCESS`;
  - task start only through a development trial launcher, and task-input, archive, remove and close-issue routes that always answer `CAPABILITY_UNAVAILABLE`;
  - management mode as an opt-in preview, with Azure DevOps, Entra, EMU, GHE.com and Copilot "independently gated and unavailable until proven";
  - PR #22's Settings switch for team runs (`management_settings.team_runs`; off answers `409 CAPABILITY_UNAVAILABLE` and holds active runs as `RUNS_DISABLED`), while PR #17's diagrams say "every route stays gated until its proof passes";
  - the BYOC proofs plan: "a failed proof disables only what depends on it", and an account limit of 3 sessions "until Proof 7".
- Each switch doubles the states that agents must build and test, and readers can't tell what is actually on.
- On 29 November 2026 the owner decided: one user per software factory; everything on by default, no gating.

## Decision

1. **One owner.** An instance has exactly one owner, bound at setup to one GitHub identity (host and immutable user id). Every connection, grant, draft, run, customization, runner and secret belongs to the owner. The factory MUST refuse sign-in from any other identity.
2. **No multi-user features.** No roles, sharing, invitations, teams, per-user settings or fairness between users. The words *requester* and *instance owner* in older documents name the owner.
3. **Changing the owner is an operator procedure** that uses the existing rebind path. It is not a portal feature.
4. **Everything on.** A capability merged to `main` MUST be available in every build and deployment mode. The code MUST NOT contain feature flags, opt-in environment variables, preview modes or settings that turn a capability off.
5. **Unfinished means unmerged.** Unfinished work stays on its branch. A proof that fails blocks merging what depends on it; it never ships as a disabled switch.
6. **Preconditions, not gates.** An action MAY be unavailable only because a real precondition fails: the owner isn't signed in; a grant or a GitHub App permission is missing; the platform doesn't support the runtime; no paired runner is online; a quota is exhausted. The API answers with a precondition reason (for example `CAPABILITY_UNAVAILABLE` with `GRANT_MISSING`, `RUNNER_OFFLINE` or `PLATFORM_UNSUPPORTED`; the API spec fixes the codes), and the portal shows the reason and the fix. `CAPABILITY_UNAVAILABLE` MUST NOT be caused by a switch.
7. **The owner's click stays.** Every action that writes outside the factory MUST start from an explicit owner action: publishing a work item; starting, stopping or retrying a run; approving a plan; pairing or unpairing a runner; installing a plugin; adding an MCP server or a secret. Once the owner starts a run, its runtime acts for the owner within that run's limits. Merging stays on the platform.
   - *Amended 2026-12-03 by [ADR 0026](0026-owner-initiated-in-portal-pull-request-merge.md) (accepted):* automatic merging remains prohibited, while an explicit owner click on **Merge pull request** in the portal is authorized through the effect ledger (`merge_pull`, bound to the expected head SHA).
8. **Settings are values, not switches.** Limits and defaults (pieces per run, sessions at once, review rounds, plan revisions, default runtime, default models) are values the owner can tune, with safe defaults. No value removes a capability, so a limit can't be set to zero.

## Considered options

- **A multi-user instance with roles.** Rejected for now: identity, data isolation, fairness and audit would outgrow a personal tool. A team runs one instance per person.
- **Feature flags for unfinished capabilities.** Rejected: they hide untested states, they already contradict each other across PRs, and they let unfinished code reach `main`.
- **Proof gates at run time.** Rejected: a proof is evidence for a merge, not a runtime state.

## Consequences

- One behaviour per capability: no flag matrix in code or tests.
- `main` stays shippable. The discipline moves to PR review and CI ([ADR 0025](0025-pull-requests-run-tests-coverage-and-a-build.md), proposed).
- Tables keep their user keys, but no code path serves a second user.
- The owner-claimed (management) mode is the product, no longer a preview. Whether the file-configured legacy identity mode stays as a second way to set up identity is decided in ADR 0022; it doesn't change rule 1.
- `npm start` stays a development mode (ADR 0005, point 9). Its development shortcuts are not product switches.
- To remove, in the PRs that next touch them:
  - `FACTORY_COPILOT_ACCESS`: Copilot is available as soon as the owner has a Copilot grant.
  - The trial-only task launch, which runs replace. Routes that always answer `CAPABILITY_UNAVAILABLE` are either built or deleted.
  - Preview gating of Azure DevOps, Entra, EMU, GHE.com and Copilot in management mode. Each becomes a precondition or an explicit non-goal.
  - `management_settings.team_runs` and `RUNS_DISABLED` (PR #22, when it is re-cut).
  - "Every route stays gated until its proof passes" (PR #17's text and the `github-team-runs` diagrams).
  - In the BYOC spec and proofs plan: "a failed proof disables only what depends on it" becomes "a failed proof blocks merging what depends on it", and the account limit of 3 becomes a default the owner can tune.
- **Risk:** one owner's tokens do all the work, so a compromised factory exposes that owner's access. The vault, short-lived tokens and the trust boundaries carry that weight (ADR 0009; ADRs 0022 and 0023, planned).

## Amendments

- 2026-12-21: [ADR 0037](0037-two-execution-runtimes.md) retires the
  examples about pairing compute in rules 1, 6 and 7. The one-owner,
  availability and explicit consent requirements are unchanged.
- 2026-12-24, matching the code:
  - Rules 4 and 8 have exceptions. **Team runs** can be `off` or `factory_managed` only. **Disable
    repository authorization** stops the owner from connecting or reconnecting GitHub repositories;
    connected ones keep working. `FACTORY_REPOSITORY_AUTO_SYNC=0` turns off the server's own
    recovery, but the Issues page still retries a failed read. Visual evidence checks are off by default.
  - `POST /api/auth/:provider/start` always answers `CAPABILITY_UNAVAILABLE`, so
    `GET /auth/:provider/callback` never has a sign-in to finish.
  - The removals listed under Consequences are done, apart from the **Team runs** setting and the two
    sign-in routes above. The items about paired hosts no longer apply. ADR 0009 is retired, and ADRs 0022 and 0023 are proposals.

## References

- [ADR 0004](0004-storage-embedded-sqlite-and-a-separate-vault.md) · [ADR 0005](0005-how-the-parts-connect.md) · [ADR 0037](0037-two-execution-runtimes.md)
- [Glossary](../../GLOSSARY.md): owner, operator, precondition
