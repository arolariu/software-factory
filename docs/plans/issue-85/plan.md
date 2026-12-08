# Show not-planned work items in an Archived issue view

## Problem

The portal's Issues page has Open and Closed views, but a synced work item
currently carries only GitHub's binary `open` or `closed` state. A GitHub issue
closed as `not_planned` is therefore stored and shown with completed work. The
provider adapters, shared wire schema, snapshot indexing and `IssuesPage` all
assume only two issue states, so the missing distinction cannot be fixed by a
UI-only filter.

## Goals

- Preserve the platform's close reason during read/sync, including GitHub
  `state_reason`.
- Keep the factory's work-item state binary; derive an `open`, `closed` or
  `archived` view classification without creating another issue state.
- Put closed `not_planned` work in Archived and every other closed work in
  Closed, including legacy rows with no saved close reason.
- Give Open, Closed and Archived one accessible segmented control and the same
  loading, error, sync, search, pagination and empty-state paths.
- Move a row between views on the next successful Sync when the platform state
  changes, including a reopened issue.
- Cover provider normalization, snapshot indexing, missing close reasons and
  the portal interaction with focused tests.

## Non-goals

- Closing, reopening or otherwise changing work items on a platform.
- Bulk archive actions, a new first-class archive operation or a new persisted
  work-item lifecycle state.
- Redesigning the Issues page, its filters, detail panel or run controls.
- Adding tab badges or counts where the page does not already show them.
- Changing pull-request states or unrelated connector behavior.

## Approach

### Normalize one optional close reason

Extend the existing `issueRow` wire shape with an optional, nullable close
reason. GitHub's adapter will copy `state_reason` into that normalized field as
one of `completed`, `not_planned` or `reopened`; an absent or null provider
value remains absent/null. The Azure DevOps adapter will set the same
normalization from the work-item state category: `Removed` is `not_planned`,
`Completed` is `completed`, and active categories carry no close reason. This
keeps one platform-neutral field and applies the connector mapping already
described by ADR 0015.

Both list rows and detail rows use the existing `IssueRow` path, so the field is
available consistently without another provider read or duplicate model. The
property is optional because `repository_rows.payload` already contains
serialized rows from earlier builds. Those rows remain readable before the
next Sync and therefore need no table rebuild or backfill migration.

### Classify the view in one shared function

Add one pure classification helper with exactly these rules:

1. `state === 'open'` is `open`, even when the provider returns `reopened`.
2. A closed row whose close reason is `not_planned` is `archived`.
3. Every other closed row is `closed`, including a completed, reopened,
   absent or unknown legacy close reason.

The API query's `state` remains the requested *view*, so its accepted values
become `open | closed | archived`. During Sync, `createRepositoryService.save`
uses the helper to choose the `repository_rows.view_state` while continuing to
persist the original binary `row.state`. This means old rows in the Closed
snapshot are predictable, and a successful Sync replaces the snapshot so a
reopened or reclassified item moves to Open or another view. No schema
migration is needed because the existing payload is validated JSON and the
snapshot's `view_state` is already an arbitrary text index for the current
views.

The classification is also the unit-tested source for snapshot filtering.
Provider code only maps source values; the portal does not reclassify server
data because the endpoint returns exactly the selected view.

### Extend the existing Issues page

`IssuesPage.svelte` keeps its current load and state paths but widens
`stateFilter` to include `archived` and adds an Archived button beside Open and
Closed. Buttons stay keyboard-accessible native controls inside the existing
labelled segmented group and expose their selected state with `aria-pressed`.
Selecting Archived loads the same endpoint with `state=archived`; it therefore
inherits the existing aggregated connection loading, error, Sync and polling
behavior. The existing empty-state interpolation provides an Archived-specific
message, while search, assignment, active-run and pagination controls continue
to apply to the selected rows.

No new launch behavior is introduced: run launch remains limited to the
existing `issue.state === 'open'` guard.

```mermaid
sequenceDiagram
  autonumber
  participant GitHub
  participant Provider as Repository adapter
  participant Sync as Repository snapshot store
  participant API as Issues read endpoint
  participant Page as Issues page

  GitHub->>Provider: Issue state and state_reason
  Provider->>Provider: Normalize optional close reason
  Sync->>Provider: Read every issue during Sync
  Provider-->>Sync: Binary state plus close reason
  Sync->>Sync: classifyIssueView(row)
  alt Open issue
    Sync->>Sync: Index under open
  else Closed, completed or reason missing
    Sync->>Sync: Index under closed
  else Closed as not planned
    Sync->>Sync: Index under archived
  end
  Page->>API: GET issues?state=archived
  API->>Sync: Read one existing snapshot view
  Sync-->>API: Archived rows only
  API-->>Page: Snapshot with existing freshness and paging fields
  Note over GitHub,Page: The next successful Sync replaces the indexes and moves reopened or reclassified rows.
```

## Risks and mitigations

- **A legacy cached row has no close reason.** The classifier defaults closed
  rows with missing data to `closed`, so they never fail validation or vanish.
  A later Sync enriches them and moves `not_planned` rows to Archived.
- **GitHub can report a reason on an open issue, especially after reopen.**
  The binary `state` wins before close reason, so reopened rows stay in Open.
- **A stale snapshot could expose the same row in two views.** Each successful
  Sync deletes the previous source rows, then derives exactly one `view_state`
  per row with the shared classifier.
- **Platform normalization could diverge.** Provider contract tests cover
  GitHub `completed`, `not_planned`, `reopened` and missing reasons, plus Azure
  DevOps `Completed` and `Removed` categories.
- **Archived could acquire inconsistent client filtering.** The page consumes
  only the server-selected view and uses the same loader, filters and error
  rendering as Open and Closed.
- **A state reason is not a new lifecycle.** The persisted issue state remains
  `open | closed`; the close reason is optional metadata and Archived is only
  a presentation/query classification.

## Verification strategy

Implementation pieces run focused tests first: shared classification, GitHub
and Azure DevOps adapter normalization, repository sync/indexing, and
`IssuesPage` browser-mode behavior. The implementation then runs the existing
`npm run check`, `npm test`, `npm run build` and `npm run coverage` scripts under
the pinned Node 24.22.3/npm 12.2.3 environment. Focused portal tests verify
keyboard-operable native buttons, `aria-pressed`, Archived loading/empty/error
states, request URLs and row movement after reload. The UI piece captures
before/after screenshots for the pull request without committing generated
artifacts.

## Pieces

The pieces below are implemented and reviewed independently in this same pull
request. Each piece keeps existing behavior until all dependencies are
complete; the final piece updates architecture evidence and records the full
verification and visual evidence.

```json
{
  "summary": "Add one optional platform close reason to the existing issue row, classify the binary open/closed model into Open, Closed and Archived in one shared helper, and use that helper to index synced snapshots. Treat missing legacy reasons as Closed, preserve Open for reopened items, expose state=archived through the existing endpoint, then extend the existing Issues page segmented control and its tests. No new lifecycle state or migration is introduced; a successful Sync repopulates the derived views and moves changed issues.",
  "pieces": [
    {
      "id": "classify-close-reason",
      "title": "Normalize and classify issue close reasons",
      "scope": "Extend the existing shared issue-row schema with one optional nullable normalized close reason and add one pure helper that classifies a row as open, closed or archived. Map GitHub state_reason and Azure DevOps state categories into that field on both list and detail rows. Keep the persisted state binary; do not add routes, snapshot indexing, or UI yet. Add focused schema/helper and provider-adapter tests, including completed, not_planned, reopened and missing values.",
      "acceptanceChecks": [
        "The one normalized close-reason field supports completed, not_planned and reopened without duplicating provider fields",
        "GitHub list and detail rows preserve state_reason, while missing state_reason remains accepted",
        "Open state always classifies as open, closed not_planned as archived, and all other closed rows as closed",
        "Azure DevOps Completed maps to completed and Removed maps to not_planned in the same shared shape",
        "Focused tests cover every classification branch and provider normalization without introducing a migration"
      ],
      "dependsOn": []
    },
    {
      "id": "index-archived-snapshots",
      "title": "Index issue snapshots by the three derived views",
      "scope": "Allow archived in the existing issue query schema and use the shared classifier while saving repository rows so exactly one view_state is assigned. Preserve the existing JSON payload, cursor scopes, freshness, stale retention, paging and automatic Sync behavior. Add sync/API tests proving missing legacy reasons remain Closed, not-planned rows appear only in Archived, and a subsequent Sync moves reopened or reclassified rows. Leave rendering to the next piece.",
      "acceptanceChecks": [
        "GET issues accepts open, closed and archived and returns only rows indexed for the requested view",
        "A closed not_planned row is absent from closed and present once in archived",
        "A closed row missing its close reason remains predictably present in closed",
        "A later Sync can move an archived issue to open when reopened or to closed when its reason changes",
        "Existing stale, paging, cursor and provider-failure behavior remains covered"
      ],
      "dependsOn": [
        "classify-close-reason"
      ]
    },
    {
      "id": "render-archived-tab",
      "title": "Add the Archived issue view to the portal",
      "scope": "Extend IssuesPage's existing state filter and segmented control with Archived, reusing the current loader, search, facets, sync, detail, empty, loading and error rendering. Request state=archived when selected, keep run launch restricted to open rows, and use native buttons plus aria-pressed and the existing group label for keyboard and screen-reader access. Update focused browser-mode tests only; do not redesign the page or add unrequested tab counts.",
      "acceptanceChecks": [
        "Open, Closed and Archived are visible together and selecting each requests its matching state query",
        "Archived has the existing loading, error, empty, refresh, search and pagination behavior",
        "Archived rows do not expose run launch controls and Open behavior remains unchanged",
        "The tab control is operable by keyboard and exposes proper pressed and group labels",
        "Portal tests cover Archived selection, its empty/error paths, and returned row display"
      ],
      "dependsOn": [
        "index-archived-snapshots"
      ]
    },
    {
      "id": "document-verify-archived",
      "title": "Document and verify the Archived issue view",
      "scope": "Update only architecture documentation and diagrams directly changed by the three-view issue classification, including the repository sync/data-model wording and issue-specific ADR references. Record complete targeted and full verification with npm scripts under the pinned toolchain, add before/after UI screenshots to the pull request, and leave generated visual artifacts out of the commit unless an existing repository convention requires them. Do not change unrelated architecture or behavior.",
      "acceptanceChecks": [
        "The architecture overview or affected sync diagram shows close-reason normalization and one-of-three snapshot indexing",
        "The data model describes the optional payload metadata and that no schema migration is required",
        "npm run check, npm test, npm run build and npm run coverage pass",
        "The pull request includes before/after screenshots and names issue #85 and the issue ADR",
        "Only directly related implementation, tests and documentation are present in the pull request"
      ],
      "dependsOn": [
        "render-archived-tab"
      ]
    }
  ]
}
```
