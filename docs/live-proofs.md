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

## GitHub and Copilot trials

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

The trial and team-run proof wrappers execute TypeScript entrypoints directly
from `src/` by default (pass `--dist` or set `FACTORY_USE_DIST=1` to run
compiled `dist/` files). The standalone access check above is also linked from
the [setup guide](../README.md#check-copilot-access).

For the following trials, install the app on the disposable repository and
replace the example owner, name and immutable numeric IDs.

### Single-session trials

These entry points test the earlier SDK cloud handshake, not the
[issue-run runtimes](architecture/runtime-capability-matrix.md). Use a repository
with a non-sensitive README and Issues and Pull requests read access. Start with
the [CLI trial](../src/server/slices/tasks/trials/copilot-cloud-trial.ts):

```bash
bash scripts/check-copilot-cloud.sh https://github.com/OWNER/REPOSITORY REPOSITORY_ID GITHUB_USER_ID
```

Confirm the repository, then approve the fresh device code. This requests one
billable README summary. A returned message ID alone does not confirm delivery.
If delivery is ambiguous, inspect the session on GitHub before trying again.
Missing usage is not zero usage.

For the [portal trial](../src/server/slices/tasks/trials/copilot-portal-trial.ts) on the same
repository, run `bash scripts/start-copilot-portal-trial.sh REPOSITORY_ID GITHUB_USER_ID`.
Set up a trusted local TLS proxy for `https://factory-trial.localhost:3444`,
bound only to loopback, preserving `Host` and forwarding to the printed backend.
Visit `/setup`, pair, sign in, connect the repository and link Copilot. The
trial can launch a task from an open issue. Reading GitHub task status requires
Agent tasks read permission. Press Ctrl+C once and wait for the trial to close
the server and remove its temporary data. This does not stop upstream sessions.

### Team run proofs

Use a disposable repository with a CI workflow on its default branch, push
access and Copilot cloud agent assignment enabled. Grant the app read/write
Contents, Issues, Pull requests and Actions, plus read Checks, Commit statuses,
Agent tasks and Metadata. These proofs can create issues, sub-issues, comments,
branches and pull requests, **and approve workflow runs**.

```bash
bash scripts/prove-team-runs.sh --repo https://github.com/OWNER/REPOSITORY \
  --repo-id REPOSITORY_ID --user-id GITHUB_USER_ID \
  --proofs all --receipt "$proof_dir/team-runs.json"
```

The [driver](../src/server/slices/runs/proofs/prove-team-runs.ts) verifies the account,
repository and push access. `--proofs` also takes comma-separated numbers.
Keep dependent proofs together: 3, 4 and 9 use 2's PR, 6 compares usage from
earlier sessions, and 10 needs a PR from 5 or 2. Use `--model` and
`--reviewer-model` to override model selection. Check the
[ten proof definitions](../src/server/slices/runs/proofs/proof-steps.ts) and the
resulting JSON receipts rather than treating an attempted proof as a pass.

## Runner checks

The [Rust workspace](../src-byoc/Cargo.toml) contains the runner, launcher,
link, gateway and proof program. Use Rust 1.95.0 as in
[runner CI](../.github/workflows/byoc-runner-ci.yml), rustfmt, Clippy and,
on Linux, OpenSSL development files. Engine checks need a Docker-compatible
engine and runner workspaces need Git 2.31 or newer.

```bash
bash scripts/test-byoc.sh
FACTORY_TEST_ENGINE=1 bash scripts/test-byoc.sh -- --include-ignored
cargo run --locked --manifest-path src-byoc/Cargo.toml -p factory-runner -- doctor
```

The first command formats **in check mode**, lints, tests and builds the gateway
and runner. The second includes tests requiring an engine. `doctor` checks the
engine, limits, Git, resources, image and network. Add `--json` for structured
output or `--build` to build a missing image. A missing image alone is a warning.

Use `factory-runner config show` to inspect [settings](../src-byoc/runner/src/settings.rs).
`FACTORY_RUNNER_HOME` overrides the per-user data directory with an absolute
path. `settings.json` accepts `capacity` (1–256, automatic by default),
`cpusPerSession` (0.5–64, default 2), `memoryGibPerSession` (1–256, default 3)
and `mountPaths` (`native` or `wsl-mnt`). See [pairing](operations.md#pair-a-runner).

### Live BYOC proofs

Review the [ten proof questions](superpowers/specs/2026-11-29-byoc-runner-design.md#proofs-before-building-the-rest)
and [per-proof requirements](../src-byoc/proofs/src/proofs.rs) first. Proofs
5 and 6 do not need a Copilot grant. For the rest use a device-flow app with
expiring user tokens and Copilot Requests access. Proof 8 also needs Contents
write and explicit confirmation to push and delete a temporary branch. Proof 10
requires a second approval.

```bash
bash scripts/prove-byoc.sh run --proofs 6 --receipt "$proof_dir/engine.json"
bash scripts/prove-byoc.sh run --proofs all --repo https://github.com/OWNER/DISPOSABLE \
  --receipt "$proof_dir/byoc.json"
```

Use `--engine` to select a specific endpoint, `--model` to choose a model or
`--parallel` to set increasing concurrency levels for proof 7. Its default
`3,6,9` can consume 18 prompts. Allow over an hour for the token-refresh proof.

Proof 5 runs on loopback by default. For a two-host LAN trial, start the listener,
transfer only its address file privately to the dialer and run the second command
there. Set `--firewall-prompt` to match the observed behavior:

```bash
bash scripts/prove-byoc.sh link-listen --scenario lan --key-file "$proof_dir/listener.key" \
  --receipt "$proof_dir/listen.json"
bash scripts/prove-byoc.sh link-dial --scenario lan --firewall-prompt no \
  --to "$proof_dir/listen.json.addr.json" --receipt "$proof_dir/dial.json"
```

When prompted, restart the listener with the same key and transfer its updated
address file. The [link CLI](../src-byoc/proofs/src/cli.rs) also supports
`internet`, `relay-n0` and `relay-self-hosted`. Use `--relay-only` for relay
scenarios and `--relay` with the relay URL for a self-hosted relay.
