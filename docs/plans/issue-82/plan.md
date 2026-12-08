# Add an Open PR action to the run view

## Problem

The run detail header gives the owner an **Open issue** external action, but no
equivalent action for the run's draft pull request. The pull request URL is
already present in `RunDetail.pull`; the portal currently uses it in the pull
request summary and elsewhere, while the header action row only exposes the
work item URL.

## Goals

- Add **Open PR** beside **Open issue** in the run detail header.
- Render it with the same `control-link` presentation, external-link icon,
  keyboard behavior, and new-tab behavior as **Open issue**.
- Bind the action to the current `RunDetail.pull.url`, so refreshed or
  recreated pull request data naturally replaces the target.
- Give **Open PR** an explicit accessible name and
  `target="_blank"` plus `rel="noopener noreferrer"`.
- Render no broken or empty pull request link when `RunDetail.pull` is `null`.
- Add focused browser coverage for the populated and absent pull request
  states without changing the existing **Open issue** action.

## Non-goals

- Creating, replacing, drafting, marking ready, merging, or otherwise changing
  pull request lifecycle behavior.
- Reconstructing a URL from a repository or pull request number.
- Changing the existing run detail API, persistence model, or run state
  machine; the authoritative URL is already available.
- Changing the legacy expandable run view in `RunView.svelte`, whose link is
  labelled **Open in GitHub** rather than the **Open issue** action named by
  this issue.
- Changing the visual or behavioral contract of **Open issue**, including its
  destination and placement.

## Approach

Update the `header-actions` block in `src/web/runs/RunDetailPage.svelte`.
Keep **Open issue** exactly as it is and conditionally render a sibling
**Open PR** anchor when `detail.pull` is non-null. The anchor will use
`detail.pull.url` directly, the existing `control-link` class and external-link
icon, and the same semantic anchor-based keyboard navigation as the issue
action. No tooltip or disabled placeholder is needed: hiding the action follows
the run header's existing "Waiting for Copilot's pull request" state and
guarantees that no empty link exists before a pull request is available.

The run detail reader already returns the authoritative current pull request
from the run record. `RunDetailPage` reloads that detail object through its
existing page loader, so a pull request change or recreation updates the
button target without a new client cache or a separately constructed URL.

```mermaid
flowchart LR
  store["Run store<br/>current RunRecord.pull"] --> reader["Run detail reader"]
  reader --> dto["RunDetail API<br/>pull: { number, url } or null"]
  dto --> page["RunDetailPage header"]
  page -->|pull exists| pr["Open PR anchor<br/>href = pull.url"]
  page -->|pull is null| hidden["No PR action"]
  page --> issue["Existing Open issue anchor<br/>href = issueUrl"]
  pr --> github["GitHub pull request in new tab"]
  issue --> workItem["GitHub issue in new tab"]
```

Add the focused assertions to the colocated
`src/web/runs/RunDetailPage.test.ts` browser suite. Mount one detail with a pull
request and verify the accessible **Open PR** link, class, current URL,
`target`, and `rel`; mount another detail with `pull: null` and verify that
neither an **Open PR** link nor an empty pull URL appears. The tests also keep
an assertion on **Open issue** so its unchanged URL and external-link behavior
remain covered.

No new dependency, route, schema, migration, or server-side behavior is
required.

## Risks and mitigations

- **A stale pull URL could survive a refresh.** The anchor derives directly
  from the freshly loaded `detail.pull` object and is not copied into local
  state, so the existing reload path replaces it.
- **A pull request may not exist yet.** The anchor is conditionally rendered
  only when `detail.pull` is present; no disabled, empty, or guessed URL is
  emitted.
- **The external action could be less accessible than the neighboring
  action.** It reuses the same anchor class, visible text, external SVG
  treatment, and native keyboard semantics, with browser assertions for its
  accessible role/name and attributes.
- **A broad UI edit could alter the issue action.** The change is limited to
  one conditional sibling in the header action row, with a regression
  assertion for the issue link.

## ADR

See [adr.md](adr.md).

```json
{
  "summary": "Expose the current run pull request through one conditional external-link action in the existing run detail header, reusing detail.pull.url and the Open issue presentation. Cover present and absent PR data in the colocated Svelte browser tests without changing the API or PR lifecycle.",
  "pieces": [
    {
      "id": "add-open-pr-action",
      "title": "Add the Open PR action and focused run-view tests",
      "scope": "In src/web/runs/RunDetailPage.svelte, add a control-link Open PR anchor beside the unchanged Open issue anchor, only when detail.pull is non-null. Use detail.pull.url, target=_blank, rel=noopener noreferrer, and the existing external-link icon and keyboard-accessible anchor semantics. In src/web/runs/RunDetailPage.test.ts, cover the action with a current PR URL and its absence when pull is null, plus an unchanged Open issue regression assertion. Do not modify run persistence, the run API contract, PR lifecycle behavior, or RunView.svelte.",
      "acceptanceChecks": [
        "A run detail with a pull URL shows keyboard-focusable Open issue and Open PR anchors together in the header.",
        "Open PR uses the current detail.pull.url, opens a new tab, declares rel=noopener noreferrer, and uses the same control-link and external-icon styling as Open issue.",
        "Reloading a detail with a changed pull URL renders that new URL without reconstructing it from repository or PR number data.",
        "A run detail with pull=null renders no Open PR anchor and no empty or broken PR href.",
        "The existing Open issue href and behavior remain unchanged, and focused browser tests plus npm run check pass."
      ],
      "dependsOn": []
    }
  ]
}
```
