---
status: proposed
date: 2026-12-17
supersedes: []
superseded_by: []
amends: ["0010", "0015", "0023", "0026", "0030"]
amended_by: []
---

# Classic Git keeps the tracker and reviewed changes in a repository on the factory host

Classic Git connects one explicitly approved local Git repository to the
factory-managed runtime. The artifact branch holds the issue tracker and
portable history. An isolated clone produces reviewable commits, never edits
to an owner's existing checkout.

## Context

Git alone has no work items, hosted reviews or installation grants. Browser
access to a folder does not authorize the server to operate on a similarly
named directory. The factory may run on the desktop or as a hosted process.

## Decision

1. The owner MUST confirm a repository selected on the factory host. The
   connector MUST verify the exact Git root, filesystem identity and committed
   target ref before binding. A browser path or network remote MUST NOT be
   treated as a local selection.
2. Only factory-managed runs MAY use this connector. The factory MUST clone
   committed history without shared objects, validate output and write only
   to approved local refs. Copilot authorization remains separate.
3. Issues, local pull requests, complete structured decisions and review
   history MUST persist on the owner-scoped orphan artifact branch. The plan,
   decision notes and review documents stay with code on the run branch.
   The engine MUST retain local receipts and reconcile uncertain writes.
4. The portal MUST require explicit confirmation of the reviewed tips and
   MUST NOT update a checked-out target. It MAY observe a manual merge only
   from evidence that the final reviewed commit reached the pinned target.
5. Imported history MUST remain inert until explicit adoption. Recovery
   MUST verify the checkpoint, claim the expected epoch once and recheck
   actual Git evidence. An alias or Git author is not proof of ownership.

## Considered options

A linked worktree saves disk but shares refs and configuration before
validation. A private clone costs space and avoids that shared state.
A SQLite-only tracker would not survive a repository move or reinstall.

## Consequences

The owner must trust builds executed on this host. A complete copy includes
the artifact ref and any unmerged run refs. Copies do not coordinate writers;
an unsigned branch cannot silently transfer execution authority.

## References

- [Owner guide](../operations.md#classic-git) · [Tracker format](../architecture/data-model.md#artifact-branch) ·
  [Run takeover](../architecture/diagrams/s14-run-takeover.md) · [Original design](https://github.com/arolariu/software-factory/blob/a87f8565f26feeb97c33f5b6bf5a3583f12ef514/docs/superpowers/specs/2026-12-17-classic-git-connector-design.md)
- [Runtime contract](0037-two-execution-runtimes.md)
- [Explicit merge](0026-owner-initiated-in-portal-pull-request-merge.md)
