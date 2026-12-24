# Development proofs

These checks exercise specific integration assumptions. They are **not** the
[ordinary test suites](../CONTRIBUTING.md#work-locally), a startup requirement
or proof that a feature ships. A live check can use Copilot quota, write to a
repository or start work that continues after the terminal closes.

Use a disposable environment and a personal GitHub.com repository explicitly
approved for these checks. Do not use production grants or repositories.
Keep receipts, keys, addresses and device codes private. The examples use
`$proof_dir` for an existing private directory **outside** the checkout.

The wrappers below run TypeScript directly from `src/` on Node 24, so they need no build. Pass
`--dist` or set `FACTORY_USE_DIST=1` to check the compiled `dist/` files instead. The container
image and the desktop package do not include these tools.

## Work-item brainstorming

After `npm run build`, `npm run test:browser -- Brainstorm.e2e.test.ts`
uses two and five deterministic peers with a disposable Classic Git tracker
and twenty with an injected GitHub transport. It checks motion and reduced
motion, navigation and counts, a timed-out second draft, round recaps,
multi-page history and one creation despite a lost response. The synced
Classic Git cases retry only the writer. With unavailable GitHub context,
the owner must confirm twenty fresh verdicts and one writer turn.
It checks for zero coding runs and no private guidance in browser storage,
telemetry or the published issue. The [container smoke check](../scripts/container-smoke.sh)
restores a paused 20-agent board after replacement and backup.

None of this verifies live Copilot entitlement, model concurrency or real GitHub writes.
These checks are still open. With separate approval, repeat
[the flow](operations.md#brainstorm-a-work-item) on desktop and in the container against a
disposable repository, within an agreed usage budget. Capture only counts, timings, versions
and outcomes, never board text or grants.

- **Workers:** blank workers make no idle model calls, both chosen models and efforts are
  honored, two peers overlap, and a later discussion does not inherit context.
- **Larger groups:** sessions stay independent on a shared client, at most three turns run at
  once, no queued turn runs after a stop, and no peer is silently dropped.
- **Steering:** the original send settles and the SDK acknowledges cancellation before a
  different session uses that process.
- **Verdicts:** fresh review sessions exclude each peer's own proposal, an open objection
  pauses after three rounds, and a writer timeout keeps the verdicts without publishing.
- **Publication:** approval creates one issue and no run, also after a lost response.

## Factory-managed workspace

For the offline Git workspace, permission and change-validation checks, explicitly
clear both optional credentials:

```bash
env -u COPILOT_TOKEN -u GITHUB_TOKEN bash scripts/prove-factory-managed.sh
```

The [script](../scripts/prove-factory-managed.sh) also runs a live SDK turn
if `COPILOT_TOKEN` or `GITHUB_TOKEN` is present. `COPILOT_MODEL` can select
the model. A live turn can run commands on this host.

## GitHub and Copilot proofs

Use an interactive development terminal and set `FACTORY_GITHUB_CLIENT_ID` to
the public client ID of a GitHub App with device flow enabled.

### Check Copilot access

Use the [portal catalog](../README.md#check-copilot-access) for a linked
account. For an independent SDK check from a source checkout, run:

```bash
bash scripts/check-copilot-access.sh
```

This [CLI check](../src/server/slices/identity/copilot-access.ts) uses a fresh
device approval and reports authentication and model counts, not a subscription
name. It sends no prompt.

For the following proofs, install the app on the disposable repository and
replace the example owner, name and immutable numeric IDs.

### Team run proofs

Use a disposable repository with a CI workflow on its default branch, push
access and Copilot cloud agent assignment enabled. Grant the app read/write
Contents, Issues, Pull requests and Actions, plus read Checks, Commit statuses,
Agent tasks and Metadata.

Both proofs write to the repository, and nothing is cleaned up afterwards. The
driver lists the writes of the selected proofs and asks you to confirm them.

| Proof | What it writes |
|---|---|
| 5 · GitHub-managed work | Creates a parent issue and two sub-issues, makes the second sub-issue depend on the first, and assigns Copilot to the first. **This starts billable work.** Copilot pushes a branch and opens a pull request. The proof then posts one `@copilot` comment there, so Copilot pushes to it again. |
| 10 · Held workflow runs | **Approves every workflow run** that GitHub holds for approval on proof 5's pull request, so those workflows run. |

Proof 5 uses its own sub-issue and dependency flow and its own prompts, which
real runs do not use. A pass shows that Copilot assignment and `@copilot`
mentions work on GitHub, not that a run works.

```bash
bash scripts/prove-team-runs.sh --repo https://github.com/OWNER/REPOSITORY \
  --repo-id REPOSITORY_ID --user-id GITHUB_USER_ID \
  --proofs all --receipt "$proof_dir/team-runs.json"
```

The [driver](../src/server/slices/runs/proofs/prove-team-runs.ts) verifies the account,
repository and push access. `--proofs all` means 5 and 10. Proof 10 needs the
pull request that proof 5 opened in the same command, so it can't run alone. Use
`--model` to choose the model for proof 5. Check the
[proof definitions](../src/server/slices/runs/proofs/proof-steps.ts) and the
resulting JSON receipts rather than treating an attempted proof as a pass.
