# Read-only Information pane for Software Factory runtimes

## Problem

The portal's left rail does not explain where Software Factory runs agent work. An owner can see the Factory destinations, but there is no read-only page that describes the three runtimes or helps compare them before starting a run.

This plan adds an **Information** destination under the **Factory** heading, directly before **Skills**. Its page is documentation only: it has no settings, editable controls, mutating actions, backend state, or feature-specific network requests.

## Goals

- Register `/information` with the existing typed route and rail configuration.
- Add an Information rail item, with an information icon, between the Factory heading and Skills without changing the order of the existing items.
- Render an accessible, responsive Information page using existing Svelte 5, shell, and design-token conventions.
- Document exactly three runtimes and include every owner-supplied fact:

  | Runtime | Repository support and recommendation | Session creation and compute | Communication |
  |---|---|---|---|
  | GitHub-managed | GitHub repositories only. The issue does not state an additional task-size limit. | `@copilot` and the GitHub API schedule agentic sessions on GitHub-hosted compute. | `@copilot` and the GitHub API. |
  | Factory-managed | Recommended only for small tasks. | Copilot agentic sessions are created with the Copilot SDK on the host platform where Software Factory runs. | Software Factory communicates with the sessions using AHP. |
  | BYOC (Bring-Your-Own-Compute) | The recommended enterprise runtime; any Git repository and any task complexity, subject to the compute platform's capacity. | An installable Rust-based worker creates, hosts, maintains, and orchestrates Copilot sessions on the supplied compute platform. | Bi-directional communication between Software Factory and the worker. |

- Keep the content in a typed static array and separate the data from the presentational markup so more read-only sections can be added later.
- Include a concise side-by-side comparison of repository support, recommended task size, compute location, and communication.
- Cover route registration, rail ordering, active state, page title, and the three runtime names with focused tests.
- Preserve the existing narrow-rail keyboard behavior and render with semantic headings, visible focus, token-based contrast, and narrow-width reflow.

## Non-goals

- Runtime selection, availability probes, configuration, runner pairing, or changes to run behavior.
- A BYOC worker implementation, server route, database, persistence, Tauri work, or API schema change.
- Runtime facts not supplied by issue #44. In particular, the page will not copy unrelated phases, customizations, credentials, quotas, or polling details from architecture documents into this introductory pane.
- Introducing an i18n system. The current web app has inline English copy and no localization mechanism.
- Adding a theme picker or changing the application's existing theme architecture. The Information page uses shared color and surface variables rather than hard-coded light-theme colors.

## Approach

Add `information` to the existing page and rail unions, `railEntries`, page titles, fixed-route map, and `railHref` logic in `src/web/shell/routes.ts`. Its canonical path is `/information`; it is not repository-scoped. Add an information icon to the shared icon map so the rail follows the same anchor, SVG, active-state, focus, and mobile-menu conventions as Skills and the other Factory entries.

Add a statically rendered Svelte page, preferably under `src/web/information/`, with a typed `RuntimeInformation` array as its content source. The component uses `PageHeader`, a short introduction, one semantic `<section>` per runtime, and one responsive comparison `<table>` (with horizontally scrollable overflow at narrow widths if required). It does not call `fetch`, mount a loader, use the shell's page data, accept editable inputs, or render buttons. `AppShell.svelte` loads and renders it only for the Information route and otherwise leaves the shell's behavior unchanged.

The copy is the narrow owner-facing contract in this issue. It must use **GitHub-managed**, **Factory-managed**, **BYOC**, **Copilot SDK**, **AHP**, and **bi-directional** exactly as specified, while avoiding claims that a fourth runtime or another execution path exists. Where the issue leaves a fact unspecified, use explicit wording such as "No additional task-size limit is specified" rather than inventing one.

```mermaid
flowchart LR
  owner["Owner selects Information"] --> route["Existing SPA route config"]
  route --> rail["Factory rail active state"]
  route --> shell["AppShell renders InformationPage"]
  data["Typed static runtime data"] --> shell
  shell --> sections["Three runtime sections"]
  shell --> comparison["Responsive comparison table"]
  sections --> ownerView["Read-only browser pane"]
  comparison --> ownerView
```

## Tests and verification

Route tests in `src/web/shell/routes.test.ts` will verify `/information`, its title and rail id, its canonical href, and that it does not acquire the repository query. `src/web/AppShell.test.ts` will verify the exact Factory rail order and active state, and exercise client-side navigation to the page. A focused Information page test, colocated with the component if needed, will verify the three runtime names, required detail phrases, semantic headings, the comparison fields, and the absence of inputs and buttons.

The implementation pieces also run the repository's existing targeted Vitest browser tests, `npm run check`, and the relevant lint/type/build checks available in the current package scripts. A reviewer should confirm that the diff has no backend files, no API call in the new page, and no hard-coded colors that bypass shared light/dark-safe tokens.

## Risks and mitigations

- **Terminology drift:** Accepted runtime architecture and the issue use different levels of detail. Mitigation: the page states only the issue's three runtimes and five requested dimensions; it does not present implementation behavior beyond the requirement.
- **AHP wording can be mistaken for BYOC transport documentation.** Mitigation: use AHP only in the required Factory-managed description and describe BYOC communication generically as bi-directional, without inventing a protocol.
- **Shell changes can alter existing navigation.** Mitigation: register Information through `railEntries` and `railHref`, keep all existing entries in place, and assert the complete rail order.
- **The app has no localization or dark-theme switch today.** Mitigation: follow existing English copy conventions and use the existing theme variables, borders, surfaces, focus rule, and `prefers-reduced-motion` behavior so the page remains portable to a dark token set.
- **Documentation density at narrow widths.** Mitigation: use readable sections and a table wrapper with overflow reflow rather than compressing columns or hiding facts.

## ADR

See [adr.md](adr.md). The decision is presentation-only and does not amend an existing runtime ADR.

```json
{
  "summary": "Register a canonical, non-scoped Information route and Factory rail entry, then add a static typed Svelte pane that documents and compares exactly the three issue-defined runtimes with focused route, navigation, content, and accessibility checks. The work remains frontend-only, read-only, and does not change runtime behavior.",
  "pieces": [
    {
      "id": "register-information-route",
      "title": "Register the Information route and rail entry",
      "scope": "Extend src/web/shell/routes.ts with the information page and rail ids, /information route, title, href, and a Factory-group entry before Skills. Add the shared information icon and focused route tests for the canonical route, href, and unscoped behavior. Leave pane markup and AppShell rendering to the dependent piece; do not change the relative order of any existing entry.",
      "acceptanceChecks": [
        "The rail configuration lists Information immediately before Skills, with every existing item in its original relative order.",
        "routeOf('/information') returns the Information title and rail id, and its canonical href is /information with no repository query.",
        "The shared icon registry includes the Information icon, and existing route and shell conventions remain unchanged."
      ],
      "dependsOn": []
    },
    {
      "id": "build-information-pane",
      "title": "Build and wire the read-only runtime Information pane",
      "scope": "Add a typed static runtime content source and a presentational Information page under src/web, wire it through AppShell, and style it with shared portal tokens. Render an intro, one section for each exact issue-defined runtime, and a responsive comparison covering repository support, recommended task size, compute location, and communication. Add focused component and shell tests for content, active navigation, accessibility structure, narrow layout behavior, and the absence of inputs, mutating controls, and page-level network calls. Leave all runtime and backend behavior untouched.",
      "acceptanceChecks": [
        "Selecting Information renders the page, sets its rail item as current, and uses Information as the page and document title.",
        "The page contains exactly three runtime sections named GitHub-managed, Factory-managed, and BYOC, with all owner-supplied repository, task-size, creation, compute, and communication facts.",
        "A responsive side-by-side comparison covers repository support, recommended task size, compute location, and communication.",
        "The pane is semantic, keyboard readable, theme-token based, narrow-width responsive, and contains no inputs, mutating buttons, or fetch/API logic.",
        "Focused tests cover the complete rail order, client-side navigation and active state, and all three runtime names; existing type checks and targeted tests pass."
      ],
      "dependsOn": [
        "register-information-route"
      ]
    }
  ]
}
```
