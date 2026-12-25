---
version: 1
slug: "src-web-slices-jobs-jobspage-svelte"
primary_target: "src/web/slices/jobs/JobsPage.svelte"
related_targets: ["src/web/slices/jobs/model.ts","src/web/slices/jobs/components/JobContractPane.svelte","src/web/slices/jobs/components/JobsRailPane.svelte","src/web/slices/jobs/components/JobRunEvidence.svelte","src/web/slices/jobs/components/JobInstructionStudio.svelte","src/web/slices/jobs/components/JobOutputDrawer.svelte"]
---

# Scheduled Copilot jobs

Mode: operate. The [Jobs page](../../src/web/slices/jobs/JobsPage.svelte) at `/jobs`
lets the owner schedule recurring Copilot work for a repository.

## Direction contract

**THESIS:** Keep the live register and inspector, but let the owner pin a
result without losing the instructions or schedule.

**OWN-WORLD:** Follow the [portal](portal.md). Pair each job with ten labeled
pills, one for each of its latest runs: green succeeded, blue running, red failed,
amber needs publish and grey no run. Reserve monospace for
cron expressions, hashes, versions and instructions.

**STORY:** Show [what each policy writes](../../src/web/slices/jobs/model.ts)
in template previews and when creating or editing a job. Factory-managed jobs
save reports or drafts on the artifact branch. The owner publishes individual
issues. GitHub-managed draft PR jobs open a tracking issue with the instructions
and assign Copilot at execution time. Jobs cannot select owner skills or MCP servers.

**FIRST VIEWPORT:** Keep `My Jobs` and `Starter Templates` in the compact
register. Put the contract beside the studio and pin output below both.
Resize the register width, contract width and output height independently.
Stack on narrow screens without hiding the selected result.

## Selection and actions

- Studio tabs, in order: `Instructions`, `Diff`, `Last Run`, `Last job runs`.
  `Last Run` shows details, input and output for the newest execution. The
  filterable ledger shows date, version, duration, measured cost and result.
  Keep older pending decisions reachable. Selecting an older result changes
  the pin, not the latest execution, version or unsaved edits.
- Apply a completed save only to its job and submitted buffer. Keep newer
  edits, and keep **Show contract** available after the studio stacks.
- Keep text search, status and repository filters, schedule presets, timezone,
  upcoming runs, branch readiness and drift review. Distinguish saving a
  contract, saving instructions and running the job. Preview the artifact
  branch write before using a starter template.
- A recipe in New job fills the form without writing. Keep the repository,
  branch and model. Ask before replacing edits, even to just the runtime,
  output policy or reasoning effort. Show what **Create job** activates and where the output goes.
- Let the owner edit while models load, but wait for the catalog before either
  creation action. Offer and default to enabled models only. Keep saved models
  visible. Show **Runtime default** when no model is available and distinguish
  missing or expired access, a failed catalog read and no eligible models.
  Show **Reconnect Copilot** when inspection discovers expired access, too.
- Default the repository only on untouched forms. If a refresh invalidates
  a reviewed target in New job or Starter Templates, keep the draft and ask
  the owner to choose a ready repository. Never substitute another target.
- While creating a job, show progress and lock edits, dismissal and register
  changes. Leaving cannot cancel a request already sent. Keep the draft
  editable after a refusal or an error before sending.
- If creation is unconfirmed, including a rate limit while checking a saved
  schedule, keep the original request in memory for that
  owner and connection across navigation. Block another creation on the
  same target. A poll or **Sync** can offer **View saved job**. Offer **Retry
  original request** only when **Sync** confirms that this specific request
  can be retried at the current head. Keep its name, settings, instructions
  and request ID. Distinguish a check that needs repeating from a request that
  can no longer be retried.
  Starting a separate job requires confirmation and never submits it.
- Use keyboard-operable resizers and restore focus on return. Empty, skipped,
  failed, unmeasured and partially read results are distinct.
