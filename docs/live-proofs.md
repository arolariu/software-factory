# Development proofs

These checks exercise specific integration assumptions. They are **not** the
[ordinary test suites](../CONTRIBUTING.md#work-locally), a startup requirement
or proof that a feature ships. A live check can use Copilot quota, write to a
repository or start work that continues after the terminal closes.

Use a disposable environment and a personal GitHub.com repository explicitly
approved for these checks. Do not use production grants or repositories.
Keep receipts, keys, addresses and device codes private. The examples use
`$proof_dir` for an existing private directory **outside** the checkout.

## Work-item brainstorming

After `npm run build`, `npm run test:browser -- Brainstorm.e2e.test.ts`
uses two and five deterministic peers with a disposable Classic Git tracker
and twenty with an injected GitHub transport. It checks motion and reduced
motion, navigation and counts, a timed-out second draft, round recaps,
multi-page history and one creation despite a lost response. The synced
Classic Git cases retry only the writer. With unavailable GitHub context,
the owner must confirm twenty fresh verdicts and one writer turn.
It checks for zero coding runs and no private guidance in browser storage,
telemetry or the published issue. It does **not** verify live Copilot
entitlement, model concurrency or real GitHub writes.

The migration suite restores a v52 backup with historical votes, five
suggestions and creation receipts. The service suite checks that explicit
review of five saved suggestions costs six normal turns, whereas five
saved idea verdicts with unchanged context need only the writer.

**Earlier draft-vote protocol, Windows, 2026-12-19.** These timings predate
fresh verdict sessions. They are not benchmarks for the new workflow.
One authorized live round per size
used the built discussion service's worker pool, SDK 1.0.34, GPT-6 Luna
with reasoning off, the same short synthetic idea and an in-memory board.
No repository content, publisher, retries or extra rounds. Round time
measures the first dispatch through the last model response. Total time
also includes catalog verification, setup and teardown.

| Peers | Model calls | Sessions per client | Round | Total | Measured AI credits |
|---:|---:|---:|---:|---:|---:|
| 5 | 11 | 2 / 2 / 1 | 10.30 s | 13.74 s | 0.2470 |
| 10 | 21 | 4 / 3 / 3 | 13.15 s | 16.91 s | 0.5147 |
| 20 | 41 | 7 / 7 / 6 | 25.17 s | 33.51 s | 1.1985 |

All 35 sessions contributed and reviewed version 1. All votes agreed.
Each case peaked at three concurrent calls, no two on the same client.
Every session reported usage and closed; no client or temporary home
remained. These are single observations, not latency or price guarantees.
They do not exercise the packaged portal's login, live interruption, or
connector writes.

**Packaged recovery, same date.** The staged Windows sidecar passed the
supervisor's startup, exclusive ownership, forced-exit and restart tests.
The [Podman smoke check](../scripts/container-smoke.sh) used a disposable
[managed instance](../src/server/core/composition/portal.image.test.ts) and
verified a paused 20-agent board after replacement and SQLite backup/restore.
Separate cold-start checks in the staged Windows runtime and the read-only,
network-disabled Linux image started and retired three blank SDK clients
without opening a model session. These are readiness checks, not evidence
of an authenticated model turn on both platforms.

With separate approval, repeat [the flow](operations.md#brainstorm-a-work-item)
on desktop and in the container against a disposable repository. Verify blank
workers make no idle model calls, both chosen models and efforts are honored,
two peers overlap, cancellation releases capacity and a later discussion
does not inherit context. With a separately agreed usage budget, check
larger groups: independent sessions and usage on the same client, no more
than three simultaneous turns, no queued turns after stop, and no peer
silently dropped. Steer during a turn and confirm that the original send
settles and the SDK acknowledges cancellation before a different session
uses that process. Keep a test objection open to check the three-round
pause. Verify fresh review sessions exclude each peer's own proposal,
and that a writer timeout keeps the verdicts without publishing anything.
Check one issue and no extra run after approval and a lost response.
Capture only counts, timings, versions and outcomes, never board text or grants.

## Factory-managed workspace

In a source checkout on Node 24, the script executes `src/server/` TypeScript
modules directly without requiring `npm run build` (pass `--dist` or set
`FACTORY_USE_DIST=1` to verify compiled `dist/` artifacts instead). For the
offline Git workspace, permission and change-validation checks, explicitly
clear both optional credentials:

```bash
env -u COPILOT_TOKEN -u GITHUB_TOKEN bash scripts/prove-factory-managed.sh
```

The [script](../scripts/prove-factory-managed.sh) also runs a live SDK turn
if `COPILOT_TOKEN` or `GITHUB_TOKEN` is present. `COPILOT_MODEL` can select
the model. A live turn can run commands on this host.

## GitHub and Copilot proofs

Use an interactive development terminal and set `FACTORY_GITHUB_CLIENT_ID` to
the public client ID of a GitHub App with device flow enabled. Build first.

### Check Copilot access

Use the [portal catalog](../README.md#check-copilot-access) for a linked
account. For an independent SDK check from a development build, run:

```bash
bash scripts/check-copilot-access.sh
```

This [CLI check](../src/server/slices/identity/copilot-access.ts) uses a fresh
device approval and reports authentication and model counts, not a subscription
name. It sends no prompt. The production container omits this CLI.

This wrapper and the team-run one below execute TypeScript directly from
`src/` by default. Pass `--dist` or set `FACTORY_USE_DIST=1` to run the
compiled `dist/` files.

For the following proofs, install the app on the disposable repository and
replace the example owner, name and immutable numeric IDs.

### Team run proofs

Use a disposable repository with a CI workflow on its default branch, push
access and Copilot cloud agent assignment enabled. Grant the app read/write
Contents, Issues, Pull requests and Actions, plus read Checks, Commit statuses,
Agent tasks and Metadata.

**Only proofs 5 and 10 can pass.** The others test cloud sessions that the
factory starts itself, and the driver no longer has a way to start one.

| Proof | What happens |
|---|---|
| 5 · GitHub-managed work | Can pass. Creates a parent issue and two sub-issues, assigns Copilot, which opens a pull request, and comments on it. |
| 10 · Held workflow runs | Can pass after proof 5 in the same command. Needs its open pull request, with a workflow run held for approval. **Approves that run.** |
| 1, 2, 7, 8 | Fail with "Cloud sessions are no longer supported", **after creating real issues**. |
| 3, 4, 9 | Fail because they need the pull request from proof 2. |
| 6 | Fails because it needs a session from proof 1, 2 or 3. |

Do not use `--proofs all`: the driver continues after a failure, so it creates
the issues of every failing proof and always exits with an error. Repairing or
removing those proofs needs a decision.

```bash
bash scripts/prove-team-runs.sh --repo https://github.com/OWNER/REPOSITORY \
  --repo-id REPOSITORY_ID --user-id GITHUB_USER_ID \
  --proofs 5,10 --receipt "$proof_dir/team-runs.json"
```

The [driver](../src/server/slices/runs/proofs/prove-team-runs.ts) verifies the account,
repository and push access. It does not read receipts from an earlier command,
so keep 5 and 10 together. Use `--model` to choose the model for proof 5. Check the
[proof definitions](../src/server/slices/runs/proofs/proof-steps.ts) and the
resulting JSON receipts rather than treating an attempted proof as a pass.
