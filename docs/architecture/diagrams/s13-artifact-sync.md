# S13 · Artifact metadata sync

How does an installation avoid overwriting a newer artifact branch?

```mermaid
sequenceDiagram
  participant Outbox as Metadata outbox
  participant Store as Artifact store
  participant Repo as Artifact branch
  participant DB as Local projection
  alt Classic Git
    Outbox->>Store: Flush latest checkpoint for an owned run
    Store->>DB: Read immutable history, reserve intended commit
    Store->>Repo: Compare refs and publish checkpoint with new history
    alt Confirmed or reconciled
      Store->>DB: Confirm receipt, tracker head and snapshot version
      Store-->>Outbox: Acknowledge run
    else Unverified
      Store-->>Outbox: Defer update and hold dependent work
    end
  else GitHub
    opt Ownership hold after branch inspection
      Store->>DB: Read disputed run paths
      Store->>Repo: Recheck snapshots and provenance at the verified head
      break Missing, invalid or unverified claim
        Store-->>Outbox: Keep branch writes blocked, including Jobs
      end
      Store->>DB: Clear holds and mark that head hydrated atomically
    end
    opt Unchecked head of a ready, hydrated branch without ownership holds
      Outbox->>Store: Check the manifest and run schema formats
      Note over Outbox: If outdated, queue the newest owned run, else the newest work item
    end
    opt Queued updates and a head not yet hydrated
      Outbox->>Store: Hydrate the current head before serializing
      break Ownership unverified, hydration failed or a newer head was recorded
        Store-->>Outbox: Hold pending updates
      end
      opt Unreadable work items only
        Store-->>Outbox: Hold updates of those items and keep the head unhydrated
      end
      Store->>DB: Take changed records and cancel updates for runs now owned elsewhere
    end
    Outbox->>Store: Publish remaining updates against the checked head
    break Head changed while waiting for the write lock
      Store-->>Outbox: Defer and recheck
    end
    Store->>Repo: Commit against expected head
    alt Confirmed
      Repo-->>Store: New commit
      Store->>DB: Advance recorded head
      Store-->>Outbox: Acknowledge batch
    else Head changed
      Store->>Repo: Read changes and check contents, history and required signatures
      Store->>Store: Validate metadata records and any committed schemas
      opt Known previous run schema
        Store->>Store: Match the entire JSON value and apply the current record validator
      end
      opt Historical workers metadata
        Store->>Store: Allow owner-verified additions only, never import or publish
      end
      alt Fast-forward accepted
        Store->>DB: Apply remote changes only to matching run identities and runtimes
        Store-->>Outbox: Re-evaluate pending local updates
      else Drift
        Store->>DB: Record drift and hold writes
      end
    end
  end
```

The [local tracker](../../../src/server/slices/repo-connectors/local-git/tracker.ts)
writes full issues and comments directly. The outbox cannot overwrite them with
hosted metadata. Coalescing run updates retains every plan, decision and verdict.

The [schema verifier](../../../src/shared/slices/artifacts/branch-metadata.ts)
checks size and UTF-8. The [compatibility check](../../../src/server/slices/artifacts/github/manifest-ops.ts)
compares canonical digests of the entire v53 and v54 run schemas. JSON whitespace
and object key order do not matter, but changed values, added fields and
reordered arrays do. Only the current schema validates run records.
The parser rejects sessions that disagree with the run's runtime. Hydration
also rejects a different runtime for a known run before replacing local history.
An invalid record at a locally owned run path puts the branch in drift
even if parsing fails before the factory can read the ownership epoch.
**Jobs Sync** cannot clear that conflict by verifying the manifest, root
tree or a later signed attachment. The factory keeps the previous hydration
watermark and rechecks disputed paths even if their blob IDs are unchanged.
If the tree lists a run or work item but the blob cannot be read, the head stays
unhydrated and the factory retries even when the next poll reports an unchanged
head. An unreadable run holds every queued write and every run of that
repository, because it could be a takeover. A work item says nothing about run
ownership. If only work items are unreadable, their own queued writes wait with
a growing delay, while runs continue and all other updates are published. No
later write marks the head as hydrated before those items are read. An ownership
hold is not cleared before then either. A work item that is readable but invalid
or too large is skipped, and the next local write of that item replaces it.

Reads of different heads can overlap. The hydrator checks that its head is still
the recorded one directly before every local change, including a hold. If it is
not, the pass stops and leaves the rest to a pass over the newer head, which the
next poll, flush or ownership check starts. A work item and its blob ID are saved
together, so that pass can tell what an interrupted one changed.

Snapshots can hold plans and verdicts from an older version, or ones that
another installation shortened to fit the size limit. Hydration
[fills the missing fields](../../../src/server/slices/runs/legacy-upgrade.ts)
instead of rejecting the snapshot, so neither puts a branch on hold. A v2 plan
that lacks any field can be shown but not run: hydration also empties its
`targetPaths`, so after a takeover its run stops at `PLAN_INCOMPATIBLE`. The
owner approved values that are missing, and none may be made up. Hydration also
neutralizes text, which can make it longer. A complete v2 plan that exceeds a
limit because of that cannot run here either, but it keeps its `targetPaths`.

Startup upgrades stored v1 plans and older verdicts, on owned and mirrored
runs. It leaves a stored v2 plan that was shortened as it is. The backfill then
publishes each changed run that this installation owns, once. A mirrored run is
published only by its owner. The backfill still omits the text that
`legacy_free_text_redacted` hides. Classic Git history needs no upgrade: it
has only ever held complete v2 plans and verdicts.

The [owner-verified path](../../../src/server/slices/artifacts/github/provenance.ts)
can advance past an added `workers/<id>/meta-<revision>.json` from a previous
release. An edit, deletion or unverified addition still causes drift.

A poll also upgrades an idle branch that still has a v1 manifest or one of those
previous run schemas. It queues one known record, and the
[ordinary metadata write](../../../src/server/slices/artifacts/github/metadata-batch-writer.ts)
replaces the manifest and schemas in the same commit, even if the record is
unchanged. If the branch is already current and still holds that version of the
record, the write completes without a commit, even though a new run snapshot
would carry a later heartbeat. Each head is checked once per process, so
further polls neither queue more work nor shorten a failed write's backoff. If
the check fails, polls repeat it with a growing delay of up to five minutes; a
new head is checked at once. If a queued write is cancelled because its run was
taken over or its record is gone, the next poll checks the head again and can
queue another record. A
drifted, held or partly hydrated branch is never upgraded. Neither is a branch
without a known record; its first write uses the current format.

An installation on an older version does not know the newer schema. It reports
drift and stops writing until it is upgraded too.
[Upgrade installations that share a branch together](../../operations.md#upgrade-or-roll-back).

An installation must not force-push through drift. Inspect the diff before
acknowledging it. For a missing or oversized patch or an incomplete comparison,
Jobs links to the reviewed commits and requires confirmation after all pages load.
It never combines a head-only listing with comparison pages. Reopening the
review clears confirmation. Acknowledgement checks the reviewed head.
Adopting a higher ownership epoch can make a previously queued
run update obsolete. See [S14](s14-run-takeover.md), [sync and ownership](../data-model.md#sync-and-ownership)
and the [artifact adapter](../../../src/server/slices/artifacts/github/service.ts).
