# Development proofs

These checks exercise specific integration assumptions. They are **not** the
[ordinary test suites](../CONTRIBUTING.md#work-locally), a startup requirement
or proof that a feature ships. A live check can use Copilot quota, write to a
repository or start work that continues after the terminal closes.

Use a disposable environment and a personal GitHub.com repository explicitly
approved for these checks. Do not use production grants or repositories.
Keep receipts, keys, addresses and device codes private. The examples use
`$proof_dir` for an existing private directory **outside** the checkout.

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
the public client ID of a GitHub App with device flow enabled. The trial and
team-run proof wrappers execute TypeScript entrypoints directly from `src/` by
default (pass `--dist` or set `FACTORY_USE_DIST=1` to run compiled `dist/`
files). For model discovery without a prompt, use the [access check](../README.md#check-copilot-access).
For the following checks, install the app on the disposable repository and
replace the example owner, name and immutable numeric IDs.

### Single-session trials

These entry points test the earlier SDK cloud handshake, not the two issue-run
modes. Use a repository with a non-sensitive README and Issues and Pull requests
read access. Start with the [CLI trial](../src/server/slices/tasks/trials/copilot-cloud-trial.ts):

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

## Offline instruction sizes

The [synthetic delivery cases](../src/server/slices/runs/instructions/pass-sections.test.ts)
use the same inputs on `fa2e0d0a` and the phase-contract build. Measure
the rendered Markdown in UTF-8 bytes, including the reduced BYOC tool pin,
without saving the text. The small GitHub assignment went from 4,566 to
2,597 bytes (43% smaller). The initial local and BYOC cases include a
20,000-character issue body; compare each case only with its own baseline.

| Pass | GitHub-managed delta | Factory-managed delta | BYOC delta |
| --- | ---: | ---: | ---: |
| Initial plan | -1,969 | -2,054 | -2,173 |
| Revise plan | -2,052 | -2,025 | -2,144 |
| Correct plan | -1,861 | -1,834 | -1,953 |
| Replan | -1,911 | -1,884 | -2,003 |
| Implement piece | +461 | +488 | +419 |
| Review piece | -469 | -393 | -512 |
| Fix piece | +790 | +817 | +748 |
| Resolve conflicts | +769 | +800 | +731 |
| Repair visual evidence | +206 | +233 | Not supported |

Planning and review use field guides instead of sample answers. The larger
passes spell out verification against the starting revision, evidence for
each fix, constraints on mechanical merges and checks for matched images.
These measurements do not establish token savings or better model behavior.

## Compare run instructions

This comparison requires separate owner authorization for the disposable
repositories, writes and Copilot quota. Do not run it in CI. Use normal
issue runs, not the older trial prompts. Use a fresh run for each case
on the baseline and candidate builds. Match the starting commit, task,
runtime, owner guidance, tool selection and model settings where supported.

| Case | Evidence of a correct handoff |
| --- | --- |
| Invalid plan document | The correction addresses the named diagnostic and produces a valid plan/ADR without code changes. |
| Scoped defect | The implementer changes only the approved scope and verifies the fix. |
| Failing acceptance criterion | The reviewer writes only the assigned file and returns a head-bound `changes_requested` verdict with evidence. Missing access alone is not a finding. |
| Conflicting branches | Each resolver preserves both sides. On local and BYOC turns it resolves the prepared merge without restarting it. No agent executes the final PR merge. |
| Missing frontend evidence | GitHub updates the PR or local stages real matched images. Record BYOC as unsupported. |

For each build and runtime report accepted first attempts / eligible passes,
wrong-path edits and retries. Use the existing validators and observed file
changes, not an agent's claim that it finished. A correct negative verdict
counts as success. Separate provider failures and unsupported cases; do not
store prompts or transcripts. Investigate wrong-scope activity or regressions
before release. Offline checks alone cannot show model compliance or savings.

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
