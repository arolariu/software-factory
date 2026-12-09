# Evidence field report for the Information page

**Status:** Proposed for review  
**Date:** 2026-12-09  
**Scope:** `src/web/information/`

## Intent

The Information page should explain the Software Factory as a product, not only list
its three runtimes. It should answer four questions quickly:

1. What is Software Factory?
2. Why does it exist, and who uses it?
3. How does one scoped work item become reviewable pull-request evidence?
4. Why would the owner choose GitHub-managed, factory-managed or BYOC?

The selected direction is an editorial **evidence field report** built around the
traceable switchyard. A route diagram owns the opening. A substantial three-section
accordion ledger provides the reading depth. The visual interaction teaches the
system; it never starts, selects or configures a real run.

## Goals

- Expand the page from a runtime catalogue into a clear explanation of the
  Software Factory concept, owner model, production path, trust boundaries and
  three runtimes.
- Preserve the current Production Proof visual system: cool paper, proof rail,
  white ruled surfaces, action indigo, Segoe UI, flat borders and compact
  control-room density.
- Make the route map interactive and useful: every selectable map node opens the
  information record it represents.
- Keep exactly three persistent accordion sections: **The factory**, **The
  runtimes**, and **Production path**.
- Preserve every fact from the existing runtime page and issue #44 comparison:
  repository support, recommended use, session creation, compute location and
  communication.
- Remain completely local and read-only. The Information component performs no
  fetch, stores no backend state, writes no product state and starts no run.
- Use finite, purposeful motion to explain route focus and record changes. The
  complete content remains readable with reduced motion and without animation.
- Work at the portal's primary 1080 x 720 laptop viewport and preserve readable
  reflow at narrower widths.

## Non-goals

- Choosing a runtime for a run.
- Starting, stopping, approving, steering or recovering a run.
- Showing live runtime availability, capacity, cost or owner data.
- Replacing the Runs, Issues, Insights, Skills, MCP servers or Settings pages.
- Adding a backend endpoint, new persistence, a component library or external
  data dependency.
- Adding marketing claims, customer proof, performance benchmarks or capability
  promises not supported by the repository's ADRs and architecture.
- Adding localization infrastructure in this change.

## Anti-goals

- A landing-page hero that delays the actual explanation.
- A control panel whose route choices look like run configuration.
- Hover-only or motion-only information.
- Infinite decorative loops, entrance choreography on every section or motion
  that blocks reading.
- Repeating the runtime names in large cards with no shared production story.
- Hiding the original comparison dimensions or changing their factual wording.
- Using amber for ordinary emphasis; amber remains reserved for work waiting on a
  person.

## Product truth

The page may state only facts settled by the glossary, ADRs and current
architecture documents.

The concise product story is:

> Software Factory is a self-hosted control room for one owner. It connects
> GitHub and Azure DevOps repositories, helps draft work, coordinates Copilot
> runs and keeps the owner at consequential decisions. The source platforms
> remain the home of work items, pull requests, reviews and merges.

The shared production story is:

> One scoped work item enters a selected runtime. Planning is approved where the
> runtime supports it. Copilot sessions implement and, where available, review
> the change. Durable platform evidence returns as one or more pull requests for
> the owner and team.

The page must distinguish:

- **GitHub-managed**: GitHub-hosted compute; GitHub repositories only; a
  cloud-agent workflow with one draft pull request from plan through review.
- **Factory-managed**: the factory host; small repository work and all offline
  drafting; one local Copilot SDK session; no separate plan or automated review.
- **BYOC**: owner-supplied compute; GitHub and Azure DevOps; larger or multi-part
  work; planner, implementers and reviewer; the only route with factory-managed
  skills, plugins and MCP tools.

The existing issue #44 wording remains authoritative for the required
repository-support, task-size, session-creation, compute-location and
communication fields. In particular, the comparison keeps the established
Factory-managed communication sentence that uses AHP. The deeper runtime
description may separately explain that the factory uses the Copilot SDK on the
factory host, but it must not silently replace or reinterpret the issue #44
comparison field in this redesign. A future accepted ADR or explicit amendment
must supersede that wording before the page changes it.

## Selected approach

### Evidence field report

The opening contains a concise product thesis and a five-part evidence chain:
intent, route, work, review and proof. Directly below it, the traceable switchyard
shows:

- one work-item origin;
- one central runtime junction;
- three explicit runtime routes;
- route-specific plan, implementation and review stations;
- one pull-request destination.

Below the map, a ruled report has three persistent accordion headers:

1. **The factory**
2. **The runtimes**
3. **Production path**

Selecting a header opens that section's default report. Selecting a map node
opens the corresponding section and the specific record for that node.

The open report is an editorial three-column composition:

- a narrative explanation and owner-facing consequence;
- a factual field list and stage/evidence chain;
- a proof column covering boundaries and invariants.

This direction was chosen because it keeps the selected switchyard as the
recognizable visual anchor while giving the Information page enough depth to
teach the complete product. It also preserves a stable reading order on a dense
portal page: thesis, route, report.

## Considered alternatives

### System atlas

The annotated atlas places more labels around the map and uses a stacked
accordion record beneath it. It carries substantial information and preserves
context, but its annotation density competes with the route itself at the
1080-pixel portal viewport.

### Animated system schematic

The boundary-band schematic gives stronger technical framing and uses explicit
owner, factory, runtime and platform zones. It is informative, but it risks
reading like an internal architecture console rather than owner-facing product
documentation.

### Side inspector

Earlier rounds explored a persistent inspector beside the map. It keeps context
visible, but consumes too much width at the portal's primary laptop size and
pushes long explanations into a narrow column.

### Full-width dossier

Earlier rounds explored a map above a wide dossier. It is clear, but the
separation between map and report is weaker than the selected field-report
composition and makes the route feel less integrated with the content.

## Page structure

The page has five visual regions.

### 1. Header

Use the shared `PageHeader`.

- Title: `Information`
- Context: a concise product description that includes one owner, connected
  repositories, Copilot runs and platform pull-request evidence.
- No action controls.

### 2. Product thesis

A single white ruled strip answers what the factory is.

- Heading: the product's evidence-oriented purpose.
- Supporting paragraph: who owns it, what it connects and why the platform stays
  authoritative.
- Compact evidence chain: **Intent**, **Route**, **Work**, **Review**, **Proof**.

The evidence chain is explanatory, not live progress.

### 3. Runtime switchyard

The map is a responsive SVG route system with semantic HTML controls layered at
the origin, junction, runtimes, stations and destination.

Selectable map records:

- Work item
- Runtime junction
- GitHub-managed
- Factory-managed
- BYOC
- GitHub-managed plan, implementation and review
- Factory-managed direct route, implementation and owner review
- BYOC plan, implementation and review
- Pull request

The lanes repeat the same three station positions so their route shapes align.
They do not claim identical phases. The Factory-managed first-position record
is explicitly labelled as the direct route with no separate plan stage.

Map controls are native buttons in production. They reveal information but do not
submit, mutate or navigate.

### 4. Three-section report

Exactly one report is expanded at a time.

| Section | Default content | Map details that open it |
|---|---|---|
| The factory | Product purpose, owner, platforms, boundaries | Work item, pull request |
| The runtimes | Shared runtime contract and comparison | Runtime junction, each runtime |
| Production path | Scope, plan, implementation, review, delivery | Each route's three station records |

Accordion headers remain visible and look like tab-like chapter selectors. Each
header has an explicit accessible name and `aria-expanded`.

Selecting a new map item:

1. sets the matching section as the open section;
2. sets the matching detailed record inside it;
3. highlights that record's route;
4. moves focus only when an interaction explicitly requires it.

Selecting a section header opens that section's default record.

### 5. Runtime comparison

The runtime report contains an accessible comparison table with the original
five issue #44 dimensions. The deeper columns may add:

- session shape;
- plan behavior;
- review behavior;
- customization access;
- pull-request output.

The semantic table remains the source of truth for comparison; the visual route
is an explanatory layer, not a substitute for the table.

The production stations use this route-specific content model:

| Runtime | First station | Second station | Third station |
|---|---|---|---|
| GitHub-managed | Plan on the draft pull request | Cloud agent implements | Mention/native review and bounded fixes |
| Factory-managed | No separate plan; direct implementation | One local Copilot session | Owner reviews the pull request |
| BYOC | Planner proposes approved pieces | One implementer per piece | Reviewer and piece pull requests |

## Interaction and accessibility

### State

The only page state is local presentation state:

```ts
type InformationSection = 'factory' | 'runtimes' | 'path';
type InformationRecord =
  | 'factory'
  | 'scope'
  | 'destination'
  | 'runtime-contract'
  | 'github-managed'
  | 'factory-managed'
  | 'byoc'
  | 'production-path'
  | 'github-plan'
  | 'github-implement'
  | 'github-review'
  | 'factory-direct'
  | 'factory-implement'
  | 'factory-review'
  | 'byoc-plan'
  | 'byoc-implement'
  | 'byoc-review';
```

State is owned by `InformationPage.svelte`. It is not persisted, synchronized,
sent to the server or written into the route.

### Keyboard and assistive technology

- Every origin, runtime, stage, destination and report header is a native
  `button`.
- Buttons expose `aria-pressed` for the selected detail and
  `aria-expanded`/`aria-controls` for the accordion section.
- The switchyard uses an accessible region label and concise button names.
- The decorative SVG route lines are `aria-hidden`.
- The report panel announces its heading when content changes through standard
  DOM updates; it does not steal focus.
- Hover is optional polish only. Every fact shown on hover is also available on
  focus or click.
- Visible focus uses the existing link-blue outline rule.
- The comparison table is keyboard-scrollable when it overflows.

### Motion

The focal motion is a finite route trace:

1. The route system draws once on entry within 800 ms.
2. Selecting a map route dims the other tracks and traces the selected route
   once for 600-800 ms.
3. The corresponding report enters with a short 180-260 ms opacity and clip-path
   reveal.

Supporting motion:

- 140-180 ms route-label and accordion state changes;
- no infinite decorative movement;
- no movement of the shell, navigation or surrounding page;
- no route animation that delays the availability of text.

`prefers-reduced-motion`:

- routes render complete immediately;
- route focus changes by color and words only;
- accordion content changes without reveal motion.

## Responsive behavior

The primary target is the portal's laptop workspace.

At wide and standard laptop widths:

- the switchyard occupies the full workspace;
- the report uses three columns: narrative, facts and proof;
- the accordion headers form one row.

At narrower workspace widths:

- the switchyard keeps a minimum readable width inside a labeled horizontal
  scroll region;
- report columns collapse to a 1-up reading flow;
- accordion headers remain a horizontal, wrapping row or a compact vertical
  list without hiding a section.

Mobile is not a release target, but the page must not clip content, overlap
labels or make the comparison table inaccessible.

## Content ownership

Add a typed content module alongside the page, for example
`src/web/information/information-content.ts`. It owns:

- section and record ids;
- product thesis and evidence-chain copy;
- stage records;
- runtime records and the original comparison fields;
- proof/invariant text.

The existing `runtime-information.ts` may be expanded into this module or remain
as a small source imported by it. There must be one typed source for runtime
facts; the page must not duplicate runtime claims in Svelte branches.

Static UI labels and section text may live in the component, but all repeatable
runtime and report facts belong in typed data.

## Implementation boundaries

- Keep the route registration, shell and lazy loading unchanged.
- Keep the page's fetch behavior empty: no `fetch`, API client or shell-data
  dependency.
- Do not change runtime behavior, selection or availability.
- Do not add dependencies.
- Do not add new global theme tokens.
- Use component-local SVG and CSS with existing portal variables.
- Keep factual copy synchronized with `GLOSSARY.md`, ADR 0010, the runtime
  capability matrix and the issue #44 amendment.

The existing issue #44 ADR requires a small amendment: read-only disclosure
buttons and local presentation state are permitted on the Information page,
provided they cannot select a runtime, mutate product state or access the
network. The original prohibition on runtime-selection controls, backend state
and mutation remains.

## Test plan

Focused browser-mode tests should verify:

1. `Information` remains the level-one page heading.
2. Exactly three runtime identities remain present in typed content and the
   comparison table.
3. The original required phrases remain present, including Copilot SDK, AHP,
   Rust-based worker, bi-directional communication and the repository/task-size
   facts.
4. The page renders exactly three report accordion headers and one open report.
5. Clicking or keyboard-activating a runtime opens the runtime section and the
   correct detailed record.
6. Clicking any of the nine route-specific stage buttons opens Production path
   and the correct stage record, including the explicit Factory-managed direct
   route.
7. Clicking a top-level header opens its default report.
8. A map selection performs no fetch and renders no editable form controls.
9. The open report exposes correct `aria-expanded`, `aria-pressed` and
   `aria-controls` relationships.
10. The comparison table remains semantic and keyboard-scrollable when needed.
11. The route remains unchanged and no page-level URL or shell state is written.
12. The 1080 x 720, 767 x 900 and narrow-width render paths do not clip text,
    overlap the route labels or make the report inaccessible.

Existing route, rail-order and lazy-loading tests remain unchanged.

## Verification

Run the smallest command that covers the changed frontend module, then the
repository's required check:

1. Focused Information page Vitest browser test.
2. `npm run check`.
3. The relevant portal browser-mode suite if the focused test does not cover
   responsive layout.
4. Rendered screenshots at 1440 x 900, 1080 x 720 and the supported narrow
   workspace.
5. Normal and reduced-motion capture for one route and one report interaction.

Use Node 24.22.3, the repository's pinned runtime.

## Success

The page is successful when an owner can understand, without reading architecture
documents:

- what Software Factory is;
- why it exists;
- what stays human-owned;
- what the production path is;
- how the three runtimes differ;
- what evidence each route returns;
- where the route can stop for their decision.

The interaction should feel like reading a designed technical field report, not
operating the factory.
