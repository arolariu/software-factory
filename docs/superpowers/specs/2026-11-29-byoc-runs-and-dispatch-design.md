# BYOC dispatch beyond one pull request

**Proposal.** [ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md)
describes a swarm. Its single-PR amendment describes what shipped instead.
Today's [BYOC sequence](../../architecture/diagrams/s8-byoc-run.md) runs pieces
sequentially, allows concurrency **across issues**, and gives each pass a new
[lease](../../architecture/diagrams/m4-runner-and-lease-states.md).

## Per-piece work

After approval, file a child work item for each piece, then record dependency
links and post the plan summary. Finish filing before dispatching implementers.
Address every external write by run, kind and stable subject in the
[effect ledger](2026-11-29-run-engine-design.md#the-effect-ledger).
An interruption must not duplicate children, relationships or pull requests.

Each independent piece would get a branch and draft PR. A dependent piece
would wait for the prerequisite to **merge**, not merely finish review.
Record the head with each verdict; a moved head invalidates it. A closed,
unmerged PR would require an owner retry, not automatic reopening. Keep
`filing` and `waiting_for_merge` distinct from the states used by current runs.

## Scheduling and movement

- Apply account and runner limits to concurrent pieces as well as runs.
  Preserve deterministic oldest-ready ordering and skip full runners. Lowering
  capacity must not preempt running work.
- Parking would release a container slot between turns or while waiting for
  the owner. Resume only after acquiring capacity, with the same checkout,
  Copilot home and pinned loadout. Specify retention and cleanup before
  keeping that state on disk. A live reconnect is **not** session resumption.
- Unlike today's **Recheck** after `RUNNER_LOST`, a **Move run** command
  would let the owner choose a specific replacement runner.
  Reconcile outstanding writes, retire old leases and resume from verified
  pushed heads. No automatic failover or change of runtime. This differs from
  [taking over a run on another factory](../../architecture/diagrams/s14-run-takeover.md).

## Evidence needed

Verify [runner proofs](2026-11-29-byoc-runner-design.md#proofs-before-building-the-rest)
4 (resume), 6 (engines), 7 (concurrency) and 8 (Git). Also verify workflow
approval on runner pushes (BD1), child filing and `blocked_by` permissions
(BD2), and reconnect timing after sleep on each OS (BD3). Test a crash during
filing, out-of-order answers, loss of a runner mid-push, stale epochs and
stop while offline. A proposed [Azure DevOps connector](2026-11-29-connectors-and-azure-devops-design.md)
would need equivalent child links and separate authorization.
