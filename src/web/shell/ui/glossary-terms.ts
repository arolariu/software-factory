/** Short definitions for decisions that depend on Factory terminology. */
export const glossaryTerms = {
  artifact_branch: ['Artifact branch', 'The repository branch holding this owner’s attachments, jobs and run records. Repository readers can see it.'],
  branch_drift: ['Branch drift', 'The branch changed outside the expected history. Review the changes before accepting them.'],
  ownership_epoch: ['Run ownership', 'Taking over a run moves responsibility to this device. The previous device steps down.'],
  reviewed_head: ['Reviewed head', 'The exact commit you inspected. If it changes, review the new revision before merging.'],
  loadout: ['Loadout', 'The skills, plugins and tools pinned to a role for a BYOC run.'],
  slot_claim: ['Scheduled occurrence', 'One installation reserves this scheduled job occurrence to prevent duplicate runs.'],
  lease: ['Runner assignment', 'The factory assigns a session pass to one paired runner for a limited time.'],
} as const;
