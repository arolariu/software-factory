# Preserve newly created work-item descriptions in the Issues tab

## Problem

The create form sends the submitted description as the `body` field, but the create path does not carry that description into the state used by the Issues detail panel.

The server neutralizes `input.body` and posts it to GitHub in `src/server/identity/portal.ts`, then returns only an `issueRow` through the `issueCreated` schema in `src/shared/api/schemas.ts`. In `src/web/work/IssuesPage.svelte`, `submitWorkItem` destructures only that row, stores it in `createdRows`, clears `newBody`, and sets `expandedKey`. It never assigns the corresponding detail or starts a detail read for the newly expanded row. The detail panel renders `detail.description`, so it cannot render the description on the creation path and falls back to an empty detail state. Later selection or a synced repository read obtains the description through the normal issue-detail endpoint, which is why existing and refreshed items can behave differently.

## Goals

- Make the creation response carry the created work item's canonical Markdown description with its row.
- Seed the newly created row's detail state from that response before the row becomes expanded.
- Preserve each created row's own description when several work items are created in succession.
- Continue using the existing Markdown renderer, sanitizer, text renderer and whitespace-only placeholder rule.
- Keep the existing repository/sync detail mapping unchanged.
- Add focused server and browser regression coverage for described and undescribed creations.

## Non-goals

- Redesigning the Issues list or detail panel.
- Changing another tab or the provider/sync representation of existing issue rows.
- Adding persistence, migrations, rollout switches or a new description storage mechanism.
- Reworking the work-item composer, labels or creation error handling.

## Approach

Extend the existing `issueCreated` API response with a `description` object in the same `format` and `content` shape already used by `issue`. Build it in the create service from the body returned by GitHub, falling back to the neutralized submitted body only when that response omits the field. This keeps the immediate view aligned with the text actually sent to the platform while retaining an empty content value for a creation with no body.

On the portal side, keep the created issue row together with an immediately usable detail value. `submitWorkItem` will place the response description into that per-row state before clearing the form and expanding the row. Selecting another newly created row will use that row's own cached detail, while a normal repository/sync load will continue to use the existing `GET /api/connections/:id/issues/:key` mapping. The panel itself remains unchanged, so text, Markdown, HTML and whitespace-only handling continue to use the established renderers and placeholder.

Tests will first cover the creation API contract: a submitted body is returned as Markdown after the provider write, and an omitted body is represented by empty content. Browser tests will then cover an immediately expanded created row, no-description placeholder behavior and independent descriptions across successive creations. Existing issue-detail tests remain as the guard that provider-loaded items are unchanged.

## Risks and mitigations

- **Risk: a provider response may omit `body` even though the submitted issue has one.** Mitigate by retaining the neutralized submitted body as the server-side fallback; never rebuild it from the cleared form in the portal.
- **Risk: immediate optimistic content differs from later provider data.** Use GitHub's returned body when present, and let normal detail reads continue to replace or source the canonical synced detail after refresh.
- **Risk: several new rows could accidentally share one description.** Store the creation detail with its connection and issue key and add a succession test.
- **Risk: the API change becomes wider than this path.** Add only the `description` field to `issueCreated`; do not change `issueRow`, issue-list snapshots or the normal detail schema.
- **Security:** Continue rendering Markdown through the current sanitized Markdown path and continue neutralizing platform writes on the server. Do not render creation text through a new raw HTML path.

## Change flow

```mermaid
sequenceDiagram
  participant Form as Issues composer
  participant API as Create issue route/service
  participant GitHub as GitHub
  participant List as Created-row state
  participant Panel as Description panel

  Form->>API: title + body + labels
  API->>API: Neutralize body
  API->>GitHub: POST issue
  GitHub-->>API: issue row + body
  API-->>Form: issue + Markdown description
  Form->>List: Store row with its detail, keyed by connection + issue
  List->>Panel: Expand and render description immediately
  Note over List,Panel: Later sync reads still use the existing issue detail path
```

## Verification

- Run focused server tests for the shared schema and create service.
- Run the existing browser test file `src/web/work/WorkPages.test.ts` with the new regression cases.
- Run `npm run check`.
- Run the relevant coverage or, before merge, the repository's full required test and coverage commands if practical.
- Confirm that no files outside the implementation files and focused tests are changed by either piece.

## Pieces

1. **Return the created description from the create service.** Update the wire schema and server response, then cover provider-returned and empty-body cases.
2. **Seed and render created-row details in the Issues tab.** Associate the response description with its created row and add browser regressions for immediate rendering, no body, and successive creations.

```json
{
  "summary": "Carry the canonical description in the issue-created API response, then associate that response with the newly created Issues row so the existing description panel renders immediately without changing synced issue rows.",
  "pieces": [
    {
      "id": "return-created-description",
      "title": "Return the created description from the issue service",
      "scope": "Change the issueCreated wire response to include a bodyText description, populate it in the GitHub create service from the provider response with a neutralized submitted-body fallback, and add focused server/schema tests. Leave issueRow and repository snapshot/list shapes unchanged.",
      "acceptanceChecks": [
        "The create route returns the created issue row and a markdown description containing the provider's created body",
        "Creating without a body returns an empty description rather than an invalid or missing response",
        "Provider text still passes through the existing server neutralizer before the GitHub write",
        "Existing issue list and normal issue-detail response shapes are unchanged"
      ],
      "dependsOn": []
    },
    {
      "id": "render-created-description",
      "title": "Render a created issue description immediately",
      "scope": "Update the Issues page to store each created row with the description detail returned by the create service, seed the expanded panel from that keyed state, and add focused browser tests. Preserve the existing detail request and render path for items loaded through repository/sync data.",
      "acceptanceChecks": [
        "A newly created item shows multiline Markdown from its own description as soon as its row appears",
        "A newly created item with no non-whitespace body shows No description provided.",
        "Successive creations retain and display their own descriptions when selected",
        "After a refresh or sync, normal issue-detail loading still shows the same platform description",
        "Existing provider-loaded text, Markdown and HTML detail behavior remains unchanged"
      ],
      "dependsOn": [
        "return-created-description"
      ]
    }
  ]
}
```
