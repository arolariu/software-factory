---
status: proposed
date: 2026-12-04
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Carry a created work item's description in its creation result

Software Factory returns enough detail to render a newly created work item immediately. The creation result owns the canonical description for that operation, while the Issues list and the later repository/sync paths retain their existing shapes and behavior.

## Context

Issue #45 identifies a difference between a newly created work item and one loaded from the repository. The Issues composer posts a description as `body`, but `src/shared/api/schemas.ts` defines `issueCreated` as only `{ issue }`, and `src/server/identity/portal.ts` returns only the list row. The Issues page in `src/web/work/IssuesPage.svelte` then clears the form body, inserts the row and expands it without a detail value. Existing items obtain `description` from the normal issue-detail read, so they do not depend on the creation response.

The immediate path must still obey the platform-text rules: text written to GitHub is neutralized by the existing server boundary, and Markdown shown in the portal continues through the existing sanitized renderer. The fix should not enlarge every issue-list row with description text or make the Issues panel invent a second interpretation of the submitted form.

## Decision

1. The `issueCreated` response MUST contain the created `issue` row and one `description` body-text object using the same format and content fields as the existing issue detail.
2. The create service MUST derive that description from the provider's successful creation response when the provider returns a body, and MAY fall back to the neutralized body submitted for the write only when the provider omits it.
3. A creation without a body MUST return a description whose content is empty; the portal MUST continue applying its existing whitespace-only placeholder check.
4. The Issues page MUST associate the returned description with the created row by connection and work-item key before it clears form state and expands the row.
5. The normal issue-list, repository sync and issue-detail mappings MUST remain unchanged. A later refresh or sync MUST continue to obtain descriptions through the existing detail-read path.
6. The portal MUST continue to render the returned content through the existing text/Markdown/HTML handling; this decision MUST NOT add a raw rendering path or a new sanitizer.

## Considered options

- **Return the description with the creation response and seed per-row detail.** Chosen. It maps the provider result at the source, avoids an extra immediate read and does not change issue-list payloads.
- **Immediately issue a detail GET after creation.** Rejected because the new row can open before the GET completes, and the extra provider-backed read can fail independently after a successful write.
- **Keep the submitted `body` in the composer and build panel state from it.** Rejected because the form value is not necessarily the canonical text written after server-side neutralization, and it creates a second description mapping in the UI.
- **Add `description` to every `issueRow`.** Rejected because it changes all list/snapshot payloads and provider mappings for a problem limited to creation.
- **Add a panel fallback for a missing description.** Rejected because it treats the symptom in the rendering layer rather than carrying the value through the creation model.

## Consequences

- **Good:** A successful creation has an immediately renderable, per-row description without requiring another provider request.
- **Good:** Existing and synced issue rows keep their current wire shape and detail-read behavior.
- **Good:** The fallback remains server-side, after neutralization, so the UI does not need to duplicate platform-write transformations.
- **Cost:** `issueCreated` becomes slightly more specific than `issueRow` and needs a corresponding shared-schema and UI test.
- **Risk:** Provider-returned and submitted bodies could theoretically differ. The provider-returned body wins; normal later detail reads remain authoritative.
- **Follow-ups:** Issue #45 implements this decision in two dependent pieces: the create-service response, then the Issues-page rendering and regression tests.

## Diagrams

```mermaid
flowchart LR
  Form["Composer body"] -->|"neutralize + POST"| Create["Create service"]
  Create -->|"provider body or neutralized fallback"| Result["issue + description"]
  Result -->|"keyed by connection + issue"| Rows["Created-row state"]
  Rows --> Panel["Existing description renderer"]
  Sync["Repository/sync detail read"] -->|"unchanged"| Panel
```

## Amendments

- 2026-12-04: Initial decision for issue #45.

## References

- Issue #45: Fix missing description for newly created work item in issues list.
- `src/shared/api/schemas.ts`: `issue`, `issueCreated` and `bodyText` wire shapes.
- `src/server/identity/portal.ts`: GitHub work-item creation and response mapping.
- `src/web/work/IssuesPage.svelte`: creation, created-row merge and description rendering.
- [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md): neutralization and portal rendering boundaries.
