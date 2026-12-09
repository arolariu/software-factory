# Open the Factory run from a pull-request row

## Problem

The Pull Requests page spends a column and an extra provider request on CI
check summaries, but the useful next step for a factory-created pull request is
to open the Software Factory run that produced it. A manually created pull
request has no run, and a pull request can have more than one historical run,
so the page needs a deterministic lookup that never creates a broken route.

## Goals

- Remove the Checks column, failing-check filter, detail-fetch UI, and their
  checks-only read path from the Pull Requests page.
- Resolve pull requests against the existing run overview by repository
  connection and pull-request URL or number.
- Open the newest matching run, whether it is active or finished, through the
  existing `/runs/:runId` detail route.
- Give every row an accessible Open run action, with an explanatory tooltip
  and disabled state when no run is found.
- Keep manual pull requests usable and preserve the remaining external Review
  PR action, row details, table layout, and repository scope behavior.
- Add focused pure-helper and browser-render tests, including multiple
  matches, completed and in-progress runs, and the no-run case.

## Non-goals

- Changing the run detail view, run state machine, or run creation flows.
- Adding a run association table, migration, polling mechanism, or new run
  backend contract.
- Showing a new kind of pull-request data or changing how pull requests are
  synced.
- Replacing branch matching or platform check services with a new inference
  system.
- Capturing screenshots for the plan documents themselves; capture and pull
  request evidence belong to the UI implementation piece below.

## Approach

### Resolve from existing run data

The Pull Requests page will load the existing `/api/runs?range=10y` overview in
addition to its scoped pull-request snapshots. That response already contains
the connection id, run id, creation and update times, and the run's pull-request
URL and number for both active and terminal runs. Failure to read the overview
will degrade to no association rather than prevent the pull-request list from
loading.

A small pure helper will accept one pull-request row plus its repository
connection and a list of run-overview entries. It will only consider runs for
the same connection, match the normalized pull URL first, and use the numeric
pull key as a repository-scoped fallback. It will select the newest match by
`createdAt`, with `updatedAt` and run id providing deterministic tie breakers.
This gives reused pull-request identifiers a deterministic answer and avoids
branch matching, which is not a stable identity and is not exposed by the
run-overview DTO.

The helper does not persist the association. Pull-request and run data remain
owned by the connectors and runs modules respectively, and the browser derives
the read-only relationship at render time. No table, migration, or new endpoint
is required.

### Replace the Checks UI and its dead read path

The current Checks table cell and Failing checks filter will be removed. The
detail expansion will no longer request individual check runs; it may retain
the existing author, branch, and Copilot-session metadata. The component will
stop requesting the per-pull-request checks endpoint and remove the associated
loading, stale-request, and status-chip code.

Because the repository pull-request summary and provider contracts expose
checks only for this deleted column/detail flow, the obsolete checks field,
checks endpoint, provider reader, and their focused tests will be removed with
the UI. CI readiness and check handling inside the runs module are separate
behavior and remain unchanged.

The freed table column will be labeled Run. A matching row will render an
`Open run` action styled consistently with existing compact row links and
targeting `/runs/<encoded run id>`. It will have an accessible name such as
`Open run for PR contoso/catalog-api#84` and a title describing the destination.
An unmatched row will render a disabled Open run button with a title explaining
that no Software Factory run exists for the pull request. Native links/buttons
provide keyboard activation; existing global focus-visible styles and the row
action style must keep the focus ring visible.

```mermaid
flowchart TD
  PR["Pull Requests page"] --> P["Scoped pull-request snapshots"]
  PR --> R["Existing runs overview"]
  P --> M["Pure PR-to-run resolver<br/>same connection + URL or number"]
  R --> M
  M -->|newest match| O["Open run action<br/>/runs/:runId"]
  M -->|no match or runs unavailable| D["Disabled Open run<br/>explanatory tooltip"]
  O --> V["Existing run detail view"]
  PR --> C["Remove checks column, filter,<br/>detail read, and dead checks API"]
```

### Verification

The first piece adds unit coverage for URL matches, number fallback, connection
isolation, no match, multiple matches, active and completed runs, and
deterministic tie breaking. The UI piece extends the existing Svelte browser
tests to verify that no Checks heading or checks request remains, linked rows
open the correct encoded detail route, the newest run wins, and unmatched rows
expose a disabled button with a tooltip and accessible label. Existing
scoped-snapshot, loading, sync, error, and pagination behavior remains covered.

The existing verification commands will be used: focused Vitest browser
tests, focused server/provider tests, `npm run check`, and the repository's
coverage commands if the changed coverage warrants them. The implementation
will capture a before screenshot showing the Checks column and an after
screenshot showing both linked and disabled Open run states in the same
viewport, upload both through the available pull-request attachment mechanism,
and include them in the pull request's visual-evidence section.

## Risks and mitigations

- **A browser-side join can become stale between reads.** The runs overview and
  pull snapshots are read during the same page load and refresh together on
  the page's existing lifecycle. A missing match becomes the safe disabled
  state; it never constructs a guessed run URL.
- **The same PR number exists in several repositories.** Every candidate run
  must share the pull request's connection id, so number fallback cannot cross
  repository boundaries.
- **Multiple runs refer to one PR.** Sorting by creation time and then stable
  tie breakers makes the newest result explicit and testable.
- **The runs module or overview is temporarily unavailable.** That auxiliary
  read is optional for the PR list: failure produces no associations and a
  visible disabled explanation instead of replacing the entire page with an
  error.
- **Removing the checks endpoint changes an internal API.** Repository search
  identifies no caller beyond the Pull Requests component and its tests; CI
  checks used by run readiness use the runs module's separate ports. Removal is
  covered by type checks and server route/schema tests.
- **A disabled action may be discovered only visually.** The disabled button
  remains in the accessibility tree with an explicit label and native
  `disabled` state, and `title` plus nearby text explain why it is unavailable.

## Pieces

```json
{
  "summary": "Derive each pull request's Software Factory run from the existing runs overview, prefer the newest same-connection URL or number match, then replace the obsolete Checks UI and checks-only API with an accessible Open run action and tested disabled state.",
  "pieces": [
    {
      "id": "resolve-pr-run",
      "title": "Add and load the pull-request to run resolver",
      "scope": "Add a small pure client helper that matches a pull request and connection to existing run-overview entries by normalized URL, then repository-scoped number, and deterministically selects the newest match by creation time. Load the 10-year overview alongside Pull Requests page data and degrade to an empty association list if that auxiliary read fails. Add focused unit tests for active and completed runs, URL and number matches, no match, connection isolation, multiple runs, and tie breaking. Leave the existing table and checks API for the next piece.",
      "acceptanceChecks": [
        "A PR URL or number match opens only a run from the same connection",
        "Active and completed runs are both eligible matches",
        "With several matching runs, the newest created run is selected deterministically",
        "No-match and runs-overview failure cases return no association without throwing",
        "Pure resolver tests cover URL, number, repository isolation, no match, multiple matches, and tie breaking"
      ],
      "dependsOn": []
    },
    {
      "id": "open-run-action",
      "title": "Replace PR checks with an accessible Open run action",
      "scope": "Use the resolver from the first piece in PullRequestsPage. Replace the Checks header and cells with a Run action, remove the failing-check filter, checks detail request and checks-only component state, and remove the now-unused checks summary schema, endpoint, provider reader code, and tests. Preserve row details and the external Review PR link. Render a labeled keyboard-operable route action for matches and a disabled titled action for no-match rows, keeping existing table styling and visible focus behavior. Extend Svelte browser tests for linked, unlinked, and newest-run states. Capture a before screenshot of the Checks UI and an after screenshot of both action states in the same viewport, attach both to the pull request, and include accessible captions in its visual-evidence section.",
      "acceptanceChecks": [
        "The Pull Requests page has no Checks heading, cells, failing-check filter, or per-PR checks fetch",
        "A matching PR shows Open run and routes to the correct encoded /runs/:runId detail page for active or completed runs",
        "A PR with multiple matches uses the newest run selected by the pure resolver",
        "A manual or unmatched PR shows a disabled Open run action with an explanatory tooltip and never a broken route",
        "The action has an accessible repository-and-PR label, works by keyboard, and retains a visible focus state",
        "Browser tests cover matched and no-match button states, and obsolete checks schema/route/provider code has no remaining consumer",
        "The pull request includes attached, captioned before and after screenshots of the changed Pull Requests UI"
      ],
      "dependsOn": [
        "resolve-pr-run"
      ]
    }
  ]
}
```
