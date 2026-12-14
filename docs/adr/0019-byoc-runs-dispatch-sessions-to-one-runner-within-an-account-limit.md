---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# BYOC runs dispatch their sessions to one runner, within an account-wide limit

A BYOC run is bound to one paired runner, chosen in Configure run, and all its sessions go there. Sessions start whenever that runner has room and fewer than the account-wide limit (3 by default) are running; ready sessions wait in one queue for the account, oldest first, and a session that waits for the owner parks and frees its room. After plan approval the factory files 1 to 6 pieces; each gets an implementer session, up to 2 review rounds and one draft pull request that only the owner merges. A lost runner never fails over by itself: after a lapse window its run goes to `needs_recovery`, and the owner retries or moves the run.

## Context

- [ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) (accepted): BYOC is picked per run; a paired runner runs a swarm of planner, implementers and reviewer, one container per session, on GitHub and Azure DevOps; a run never changes runtime (rule 6). ADR 0001's limits (1 to 6 pieces, 3 at once, 2 review rounds, 3 plan revisions) carry over as BYOC defaults.
- [ADR 0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) (proposed): a runner runs as many sessions as it has room for, within an account limit the factory sets, a value under [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) rule 8; parked sessions take no room.
- The [BYOC runner design](../superpowers/specs/2026-11-29-byoc-runner-design.md): the capacity formula, heartbeats every 30 s, a lapse after 3 minutes, parking, one runner per run, the waiting order "oldest run first; within a run, resumed, then reviewers, then implementers", no failover, and "a lost runner leaves `needs_recovery`" without saying when ([M4](../architecture/diagrams/m4-runner-and-lease-states.md) leaves that here).
- PR #17 and PR #22: pieces filed as sub-issues with `blocked_by` through the effect ledger, verdicts bound to a head SHA, replacement pull requests, piece states.
- Wave 2 (proposed): the [runtime contract](../superpowers/specs/2026-11-29-runtime-contract-design.md) starts a BYOC run with the planner's lease; [ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md) files Azure DevOps pieces as child work items; [ADR 0016](0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) pins loadouts at start.
- On 29 November 2026 the owner settled that BYOC is chosen per run and that the owner merges every pull request, and accepted these limits and the account-wide limit as defaults.

## Decision

Tags: _[settled]_ decided by the owner on 29 November 2026 · _[default]_ a default the owner accepted on 29 November 2026 · _[proposed]_ new here, open for the owner's decision.

Run states, retries and the effect ledger are [ADR 0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)'s; event kinds are [ADR 0020](0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)'s. The [design](../superpowers/specs/2026-11-29-byoc-runs-and-dispatch-design.md) holds the detail.

### The runner

1. The owner MUST choose BYOC per run; the run never changes runtime and never falls back to another (ADR 0010 rules 6 and 7). _[settled]_
2. A BYOC run MUST be bound to one paired runner, chosen in Configure run; Configure run, and Start run without it, MUST preselect the runner marked default in Settings › Runners, else the only paired runner. All the run's sessions MUST go to that runner, so its checkouts and caches stay on one computer. _[proposed]_

### Room and order

3. Sessions MUST start whenever the run's runner has room, within an account-wide limit of 3 running sessions that the owner can change in Settings; there is no separate per-run cap (ADR 0007). _[default]_
4. A runner MUST compute its capacity as `min(cores / 2, (RAM − 4 GiB) / 3 GiB, disk / 10 GiB)`, at least 1, and report it in `hello` and every heartbeat. The owner MAY lower it per runner, never below 1. _[proposed]_
5. Only running sessions take room: offered, starting, working, waiting for the owner, stopping. Parked sessions MUST NOT count. A lapsed session keeps its place in the account limit until it is readopted or its lapse window ends. _[proposed]_
6. Ready sessions MUST wait in one queue for the account, oldest first by the time each became ready, then by run start, then in plan order. A session the owner unblocks (an answer, a steer, plan feedback) re-enters at that action's time. A session whose runner is full MUST NOT hold back sessions bound for other runners. _[proposed]_
7. The factory MUST NOT preempt: lowering the account limit or a runner's capacity lets running sessions finish. _[proposed]_
8. A session MUST park when its turn ends, or after waiting 10 minutes for an answer, freeing its room; it resumes in a new container, with its checkout and Copilot home, when there is room. _[proposed]_

### The swarm

9. A plan MUST have 1 to 6 pieces; a run allows up to 3 plan revisions and up to 2 review rounds per piece (ADR 0001's limits), pinned when it starts. _[default]_
10. One planner session writes the plan. After approval, filing MUST create every piece through the effect ledger before any implementer starts: on GitHub a sub-issue per piece with `blocked_by` dependencies, on Azure DevOps a child work item per piece with dependency links (ADR 0015), then one plan comment. Filing effects are run-wide. _[proposed]_
11. Each piece MUST have at most one implementer session at a time and, per review round, one reviewer session for its pull request at one head SHA. The factory opens the piece's draft pull request after the runner's first push; an uncertain effect of a piece blocks only that piece. _[proposed]_
12. A piece MUST start only when every piece it depends on has its pull request merged; until then it is `blocked`, and a run with nothing else to do is `waiting_for_merge`. Stacked pieces (a branch on another piece's branch) are a later option, not v1. _[proposed]_
13. A verdict MUST bind to the head it reviewed. Findings go to a fix session (the parked implementer resumed, else a new session from the branch head), up to the round limit; then the piece is `ready`, and the last round's fix is not reviewed again. _[proposed]_
14. Pull requests MUST be merged by the owner, on the platform; nothing merges by itself. _[settled]_
15. The factory MUST NOT mark a piece's pull request ready for review, merge it or close it. A pull request closed unmerged MUST NOT be reopened; the owner MAY retry the piece, which opens a replacement for the same work item (PR #22). _[proposed]_
16. Pieces MUST use PR #22's states (`pending`, `filed`, `blocked`, `implementing`, `in_review`, `revising`, `ready`, `merged`, `closed`, `failed`, `needs_recovery`, the last keeping `resume_state`), announced by the run events `piece.filed` and `piece.state_changed`. _[proposed]_

### Lost runners

17. After 3 minutes without a heartbeat a runner is offline and its leases lapse. A lapsed lease MUST wait for readoption for a lapse window (30 minutes, tunable); if the runner reports the session within it, the session continues at a new epoch. A factory restart restarts the clock, so the factory's own downtime never lapses a lease. _[proposed]_
18. A runner offline longer than the lapse window is lost: its lapsed sessions MUST go to `needs_recovery` with their pieces, a run that needs it goes to `needs_recovery` with `RUNNER_LOST`, and the factory rotates its BYOC grant (ADR 0009). _[proposed]_
19. Nothing fails over by itself. The owner MAY retry on the same runner or move the run to another paired runner; moving ends the old leases at once, and new sessions start from each piece's last pushed branch head, on the same branch and pull request. _[proposed]_
20. Stop MUST revoke every lease; nothing is pushed after it. A lease on an offline runner ends on the factory's side once its tokens are refused and the runner's grant is rotated; the runner deletes its checkout when it returns. _[proposed]_

## Considered options

- **A runner per session, spreading a run over runners.** Rejected: each runner clones and caches again, a fix lands where the implementer's checkout isn't, and recovery tracks several runners per run.
- **Automatic failover.** Rejected: another computer changes what runs where and what sits on its disk; the owner decides, as ADR 0010 rule 6 does for runtimes.
- **Round-robin across runs.** Rejected: one owner has no users to be fair to; oldest-ready-first keeps waits short and explainable from stored times.
- **The BYOC design's order (oldest run first, then resumed, reviewers, implementers).** Rejected: one large run takes every free place, and the role order adds rules nobody measured.
- **Stacked pieces.** Rejected for v1: a stacked pull request follows its base through every fix, and the merge order becomes the owner's puzzle.
- **A per-run cap, or preemption when a limit drops.** Rejected: ADR 0007 drops the cap, and preemption loses work and credits.
- **Lost after 3 minutes, or never lost.** Rejected: a sleeping laptop would lose its sessions, or a run would wait forever.
- **One runner per run, one queue for the account, oldest ready first, recovery by the owner.** Chosen.

## Consequences

- **Good:** a run's checkouts, image and loadout cache stay on one computer, and fixes resume where the implementer worked. Every wait has a stored reason. The account limit bounds Copilot use across all runners.
- **Cost:** a run is only as fast as its runner, even while another runner idles; moving a run takes the owner's click; a lapsed session holds a place in the account limit for up to the lapse window.
- **Risk:** parking needs BYOC Proof 4 (fallback: sessions end after each turn, and fixes and answers start new sessions from the branch head); the default limit waits for Proof 7; that runner pushes run the repository's workflows without approval is an assumption (spike BD1 in the design).
- **Follow-ups:** Wave 3: the design, S8 and L3; BYOC's `session` retry, which takes a `runnerId`, in ADR 0018's table; the piece events, `session.queued` and `run.runner_changed` in ADR 0020's catalog; the tables under [ADR 0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md); M4's notes, the capability matrix and the BYOC design's waiting order (coordinator). After the proofs: the `byoc` scheduler and the BYOC adapter.

## Amendment proposed 2026-12-13 (v1 single-PR runtime integration)

_[proposed]_ While keeping the lease, epoch, account-limit scheduler, token broker, pinned loadout, and MCP gateway wire contract (`PROTOCOL_VERSION = 1`, capabilities `sessions.v1` and `mcp.shim.v1`) unchanged so multi-PR swarm runs require no protocol redesign, v1 BYOC runs ship with single-PR runtime parity alongside `factory_managed` ([2026-12-13 BYOC runtime integration design](../superpowers/specs/2026-12-13-byoc-runtime-integration-design.md)):

1. **Single-branch / single-PR lifecycle in v1:** A v1 BYOC run executes on one run branch (`factory/issue-<N>-<8-char-runId>`) and opens one draft PR through `run_effects`: plan → owner approval → sequential piece implement → review → fix (up to 2 rounds) → conflict resolution → `ready_for_review`, where the owner explicitly merges. Multiple runs on different issues execute in parallel across runner capacity up to `account_session_limit`. Sub-issue filing, per-piece PRs, and `waiting_for_merge` remain deferred to a follow-up swarm slice.
2. **Scoped file writes for Planner and Reviewer:** Planner writes `docs/plans/issue-<N>/{adr,plan}.md` and Reviewer writes `docs/plans/issue-<N>/reviews/piece-<id>-round-<n>.md` under strict `allowedWritePrefixes` enforcement on the runner (`policy.rs`) and post-push re-verification on the Factory via the GitHub compare API; shell execution remains blocked for both roles, and zero repository code or `git` runs on the Factory host.
3. **No cross-container session parking or visual evidence in v1:** Each pass (`planner_*`, `implement_piece`, `review_piece`, `fix_piece`, `resolve_conflicts`) runs as its own lease/session on the shared run branch; a container stays alive up to 10 minutes waiting for an `ask_owner` answer (`question.ask` / `question.answer`), after which it ends cleanly (`parkedSessions` remains `0` until parking lands). `visualEvidenceEnabled` is forced `false` for `byoc` runs in v1 because the runner session image carries no browser/Playwright layer.
4. **Live console excerpts and local stdio MCP precondition:** Redacted, bounded (`<= 4 KiB`, 7-day retention) console excerpts flow over `session.events` into `run_local_session_events` for `SessionConsole.svelte` (matching ADR 0030), while `run_activity`, logs, and `byoc_tool_audit` remain strictly metadata-only. Remote HTTPS MCP servers run through `src/server/mcp-gateway/` with vault secrets never leaving the Factory; local stdio MCP servers return `SANDBOX_UNAVAILABLE` per ADR 0017 rule 11 until the ADR 0023 OS-sandbox proof passes.

## Diagrams

[S8 · BYOC run](../architecture/diagrams/s8-byoc-run.md) · [L3 · Issue to PRs, BYOC](../architecture/diagrams/l3-issue-to-prs-byoc.md) · [M4 · Runner and lease states](../architecture/diagrams/m4-runner-and-lease-states.md) · [S7 · Pair a runner](../architecture/diagrams/s7-pair-a-runner.md)

## References

- [BYOC runner and Software Factory runtime integration](../superpowers/specs/2026-12-13-byoc-runtime-integration-design.md) · [BYOC runs and dispatch design](../superpowers/specs/2026-11-29-byoc-runs-and-dispatch-design.md) · [BYOC runner design](../superpowers/specs/2026-11-29-byoc-runner-design.md) · [Run engine](../superpowers/specs/2026-11-29-run-engine-design.md) · [GitHub team runs](../superpowers/specs/2026-11-28-github-team-runs-design.md) (PR #17)
- [ADR 0001](0001-github-runs-github-managed-or-factory-managed.md) · [ADR 0008](0008-runners-reach-the-factory-over-one-iroh-link.md) · [ADR 0009](0009-byoc-credentials-are-issued-on-demand-and-rotated.md) · [ADR 0017](0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) · [Runtime capability matrix](../architecture/runtime-capability-matrix.md) · [Glossary](../../GLOSSARY.md)
