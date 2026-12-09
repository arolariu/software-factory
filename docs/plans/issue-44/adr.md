---
status: proposed
date: 2026-12-04
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Present runtime information as a static, read-only portal page

Software Factory presents the issue #44 explanation of its exactly three runtimes through a normal, unscoped Information page in the portal. The page is assembled from local typed content, uses the existing shell and route registry, and has no controls that change state or code that reads from an API. This is a documentation decision only; it does not choose, alter, or amend the behavior of a runtime.

## Context

Issue #44 asks for an Information rail entry directly below the Factory heading and before Skills. Selecting it must explain GitHub-managed, Factory-managed, and BYOC, compare their repository support, recommended task size, compute location, and communication, and remain read-only.

ADR 0002 makes the portal a Svelte static single-page application. The current shell already owns route typing, rail ordering, active state, keyboard focus, client-side navigation, and page titles in `src/web/shell/routes.ts`, `src/web/shell/Rail.svelte`, and `src/web/AppShell.svelte`. Existing strings are inline English; there is no i18n mechanism. Existing page styling uses shared tokens and component-local Svelte CSS.

ADR 0010 accepts exactly three runtimes behind one contract. The issue is the source for the small set of owner-facing facts this page must expose, including the required AHP wording for Factory-managed communication and bi-directional BYOC communication. Broader architecture details are intentionally outside this page's scope.

## Decision

1. The portal MUST add an `information` page and rail id through the existing route registry and MUST use `/information` as its canonical, repository-unscoped route.
2. The Information entry MUST be the first entry in the Factory group, immediately before Skills, and MUST use the shared rail anchor and icon rendering so active state, focus, narrow-screen behavior, and labels stay consistent.
3. Runtime copy MUST be local, typed static data containing exactly three entries: GitHub-managed, Factory-managed, and BYOC. A presentational Svelte component MUST render that data into semantic sections and a comparison.
4. The page MUST contain no editable field, runtime-selection control, mutation button, backend store, event handler that changes product state, or fetch/API code. Read-only disclosure buttons and local presentation state are permitted by the 2026-12-09 amendment. Shell-level platform reads may continue because the shell is shared, but the Information component itself makes no network request.
5. Runtime wording MUST use the facts and terms supplied by issue #44. It MUST NOT invent a task-size recommendation where the issue gives none, and it MUST NOT turn the page into runtime selection or configuration UI.
6. Styles MUST use the portal's existing design tokens, borders, surfaces, typography, spacing, focus rule, and responsive conventions. The page MUST NOT require a new component library, i18n framework, theme system, or backend route.
7. Focused tests MUST protect the complete rail order, route and active state, all three runtime names and required comparison dimensions, semantic content, the read-only disclosure behavior, and the absence of runtime selection or page-level requests.

## Considered options

- **Static registered Svelte page using typed local data.** Chosen. It fits the current SPA, makes the content easy to extend and test, and avoids backend or loading states.
- **Hard-code the pane directly in `AppShell.svelte`.** Rejected. It would couple documentation to shell orchestration, complicate testing, and make later sections harder to add.
- **Render an existing Markdown document at runtime.** Rejected. Issue copy would depend on an asynchronous read or bundled Markdown handling, create more parsing and sanitization work, and still duplicate the route and presentation concerns.
- **Add backend endpoints for information.** Rejected. The content is stable product documentation, and an API would add state and failure modes without providing owner value.
- **Add runtime selection controls beside the descriptions.** Rejected. Selection and configuration are explicitly out of scope and would make the pane mutating rather than informational.
- **Introduce localization infrastructure now.** Rejected. The app has no i18n mechanism, and a framework would exceed the narrow UI change.

## Consequences

- **Good:** The owner can reach one consistent explanation without connecting a repository or invoking a runtime.
- **Good:** Route, active-state, narrow-menu, page-title, and focus behavior remain owned by the existing shell.
- **Good:** Typed data provides one place to add another informational section or update a runtime summary without adding backend state.
- **Cost:** Runtime copy can drift from implementation as the product evolves; later runtime behavior changes must review this page explicitly.
- **Cost:** The page follows the current English-only convention and will need migration if localization is introduced.
- **Security:** The page has no untrusted input, secrets, prompts, transcripts, external rendering, or mutation path. It introduces no trust-boundary work.

## Diagrams

```mermaid
flowchart TD
  route["/information route"] --> shell["AppShell"]
  route --> rail["Information rail entry"]
  content["Typed static runtime data"] --> page["InformationPage"]
  shell --> page
  page --> details["Three runtime sections"]
  page --> table["Runtime comparison"]
  details --> browser["Read-only accessible pane"]
  table --> browser
```

## Amendments

- 2026-12-04: Initial proposed decision for issue #44.
- 2026-12-09: The Information page may use local native buttons and
  presentation-only state to disclose one field-report record and keep one
  accordion section open. These controls MUST NOT select a runtime for a run,
  mutate product state, navigate away or make a network request. The original
  issue #44 runtime facts, comparison dimensions and no-runtime behavior remain
  authoritative.

## References

- Issue #44: Add read-only Information pane documenting the three Software Factory runtimes.
- [ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md)
- [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)
- [Glossary](../../../GLOSSARY.md)
- [Runtime capability matrix](../../architecture/runtime-capability-matrix.md)
