---
status: proposed
date: 2026-12-06
supersedes: []
superseded_by: []
amends: ["0015"]
amended_by: []
---

# Derive an Archived issue view from normalized close reasons

The factory keeps a work item's persisted lifecycle state binary (`open` or
`closed`) and adds one optional normalized close reason. A closed work item is
shown in Archived only when that reason is `not_planned`; every other closed
work item is shown in Closed. The classification is shared by sync storage and
tests, while the portal continues to read a single server-selected snapshot
view.

## Context

- The repository adapters currently normalize GitHub issues and Azure DevOps
  work items to the same `IssueRow`, whose `state` is only `open | closed`.
- GitHub supplies `state_reason` with `completed`, `not_planned`, `reopened` or
  null. Azure DevOps exposes state categories, where ADR 0015 maps `Removed`
  to "closed as not planned" and `Completed` to completed work.
- `IssuesPage` requests `state=open` or `state=closed`. `repository_sync.save`
  writes each issue payload into `repository_rows` under the same two-view
  `view_state`; `snapshot` reads that indexed view.
- Cached rows are JSON payloads, so a new optional property can be introduced
  without changing the SQLite table. Existing rows may have no close reason
  and must remain readable.
- Issue #85 requires Archived to contain only closed `not_planned` work and
  Closed to contain every other closed item, including work whose historical
  reason is unknown.
- The repository's binary issue state drives existing behavior such as run
  launch availability. Archived is a view, not a new operation or lifecycle.

## Decision

1. `IssueRow.state` MUST remain `open | closed`. The factory MUST NOT introduce
   an `archived` work-item lifecycle state.
2. `IssueRow` MUST carry one optional, nullable normalized close-reason field.
   Its values are `completed`, `not_planned` and `reopened`; omitted and null
   values represent information that the provider did not supply.
3. The GitHub repository adapter MUST map `state_reason` to that field. The
   Azure DevOps adapter MUST map state category `Completed` to `completed` and
   category `Removed` to `not_planned`; non-terminal categories leave it
   absent/null. The two providers MUST NOT expose separate reason fields.
4. One shared pure classifier MUST assign a persisted row exactly one issue
   view:
   - open state is `open`;
   - closed state with `not_planned` is `archived`;
   - every other closed row is `closed`, including missing/null reasons.
5. The issue list query MAY request `open`, `closed` or `archived`. The server
   MUST use the shared classifier while writing snapshot rows, so
   `repository_rows.view_state` contains at most one placement for each row in
   a successful snapshot.
6. A successful Sync MUST replace the source snapshot and recompute all view
   assignments. A reopen or close-reason change therefore moves the row on that
   Sync without an imperative move operation.
7. Legacy payloads with no close-reason field MUST remain valid and readable.
   They are indexed or treated as Closed until a Sync supplies the reason; no
   backfill migration or eager provider request is required.
8. The portal MUST request the selected view from the server and MUST NOT
   duplicate classification rules in `IssuesPage`. It MUST use the existing
   loading, refresh, stale/error, empty, filtering and pagination paths.
9. Archived is presented through native, keyboard-operable buttons with
   `aria-pressed` in the existing labelled state control. The page MUST show no
   run-launch action for Archived rows because their binary state is closed.
10. No platform close/reopen write, bulk archive action, database migration or
    tab-count API is part of this change.

## Alternatives considered

### Make `archived` a third persisted issue state

Rejected. GitHub and the existing factory model still distinguish open and
closed; archive is a view derived from close reason. A third state would
weaken provider normalization, affect run controls and require migration and
write semantics outside the issue.

### Store `state_reason` in a separate table or column

Rejected. `repository_rows` already owns validated JSON payload snapshots, and
the close reason belongs to one row. A new column or table would add ownership
and migration complexity without changing the existing read model.

### Backfill every legacy row immediately

Rejected. A full Sync already repopulates rows and can be owner-requested or
run through the existing automatic recovery path. Treating an unknown closed
row as Closed is deterministic, safe and sufficient until that next Sync.

### Filter Closed and Archived in the browser from one all-issues response

Rejected. It would either duplicate every closed classification in the client
or broaden the response and pagination scope. The repository's existing
server-indexed snapshots already provide one view and preserve cursor and
freshness behavior.

### Treat every closed reason other than `completed` as Archived

Rejected. That would archive `reopened` or an unknown future reason and break
the issue's explicit `not_planned` rule. Only exact `not_planned` is Archived;
an open state wins and all other closed rows remain Closed.

### Preserve only GitHub close reasons

Rejected. The issue wire model is shared by GitHub and Azure DevOps. ADR 0015
already identifies Azure DevOps `Removed` as closed as not planned, so the
portal should classify equivalent provider states consistently.

## Consequences

- **Good:** Open, Closed and Archived have one authoritative classifier, and
  no issue is placed in both closed views after a successful Sync.
- **Good:** Reopens and close-reason edits need no additional write path; the
  next source snapshot naturally moves the row.
- **Good:** Legacy rows remain usable and missing data has a predictable Closed
  fallback.
- **Good:** The persistence schema remains unchanged because rows are already
  stored as validated JSON and `view_state` supports an additional value.
- **Cost:** The issue wire contract and provider fixtures must carry the
  optional field, and API/portal code must accept a third requested view.
- **Risk:** A stale pre-change snapshot cannot show an unclassified
  `not_planned` item as Archived before the next Sync. The UI may show it in
  Closed until the provider reason is refreshed, which is the documented
  legacy fallback.
- **Security:** The new field is a bounded provider enum, not platform text.
  It does not cross an agent boundary, carry credentials or change external
  write behavior.
- **Follow-up:** Implementation updates the directly affected sync data-model
  and sequence documentation, provider and snapshot tests, and the
  `IssuesPage` browser-mode tests. Pull-request evidence includes before/after
  screenshots.

## References

- [ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md)
- [ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)
- [Data model reference](../../architecture/data-model.md)
- [S2 · Connect a repository and sync](../../architecture/diagrams/s2-connect-a-repository-and-sync.md)
- [Glossary](../../../GLOSSARY.md)
- [Issue #85](https://github.com/arolariu/software-factory/issues/85)
