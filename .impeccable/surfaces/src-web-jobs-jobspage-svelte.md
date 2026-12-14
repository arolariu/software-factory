---
version: 1
slug: "src-web-jobs-jobspage-svelte"
primary_target: "src/web/jobs/JobsPage.svelte"
related_targets: ["src/web/jobs/jobs-model.ts"]
---

# Scheduled Copilot jobs

Mode: operate. The [Jobs page](../../src/web/jobs/JobsPage.svelte) at `/jobs`
lets the owner schedule recurring Copilot work for a repository.

## Direction contract

**THESIS:** Keep recent execution history above the schedule, model, output
policy and versioned instructions so the owner can inspect a result without
leaving the job.

**OWN-WORLD:** Follow the [portal](portal.md). Use amber for staged issues
awaiting a publish decision, and reserve monospace for cron expressions, hashes,
versions and instructions.

**STORY:** Show [what each policy writes](../../src/web/jobs/jobs-model.ts)
in template previews and when creating or editing a job. Factory-managed jobs
save reports or drafts on the artifact branch. The owner publishes individual
issues. GitHub-managed draft PR jobs open a tracking issue with the instructions
and assign Copilot at execution time. BYOC definitions can store loadouts but
cannot run.

**FIRST VIEWPORT:** Show `My Jobs` and `Starter Templates` beside the inspector.
Keep up to ten recent executions selectable above the contract and instruction
editor. Stack the panels on narrow screens.

**FORM:** Full-width history and side-by-side contract and instructions;
`seed:8c05621f72a99e60`. Selecting an execution changes the evidence and output,
not the instructions being edited. Keep older pending decisions accessible.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.
