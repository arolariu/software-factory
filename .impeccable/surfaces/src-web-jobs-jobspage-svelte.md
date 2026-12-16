---
version: 1
slug: "src-web-jobs-jobspage-svelte"
primary_target: "src/web/jobs/JobsPage.svelte"
related_targets: ["src/web/jobs/jobs-model.ts","src/web/jobs/JobRunEvidence.svelte"]
---

# Scheduled Copilot jobs

Mode: operate. The [Jobs page](../../src/web/jobs/JobsPage.svelte) at `/jobs`
lets the owner schedule recurring Copilot work for a repository.

## Direction contract

**THESIS:** Keep the live register and inspector, but let the owner pin a
result without losing the instructions or schedule. Use the space taken by
the old execution banner for the work itself.

**OWN-WORLD:** Follow the [portal](portal.md). Pair each job with a short
history of labeled pills: green passed, red failed, amber awaiting review,
grey no run. Preserve running and unknown states. Reserve monospace for
cron expressions, hashes, versions and instructions.

**STORY:** Show [what each policy writes](../../src/web/jobs/jobs-model.ts)
in template previews and when creating or editing a job. Factory-managed jobs
save reports or drafts on the artifact branch. The owner publishes individual
issues. GitHub-managed draft PR jobs open a tracking issue with the instructions
and assign Copilot at execution time. BYOC definitions can store loadouts but
cannot run.

**FIRST VIEWPORT:** Keep `My Jobs` and `Starter Templates` in the compact
register. Put the contract beside the studio and pin output below both.
Resize the register width, contract width and output height independently.
Stack on narrow screens without hiding the selected result.

**FORM:** Pinned output with Run ledger, first final refinement,
`seed:5409e27c9213b765`. Selected target: `jobs-pinned-ledger.html`. This
replaces the previous full-width history (`seed:8c05621f72a99e60`).

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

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
- Use keyboard-operable resizers and restore focus on return. Empty, skipped,
  failed, unmeasured and partially read results are distinct. Study-only
  sample switches and resize hints are not production actions.
