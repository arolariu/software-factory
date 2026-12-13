# Add managed runtime visibility to Runs

## Problem

The Runs page currently presents state, pieces, pull request, checks and usage but not the managed runtime that executed the run. The runs read model already owns the durable `work_mode` value and exposes it as `workMode`; however, the portal has only a two-value work-mode label for GitHub-managed and factory-managed runs, and the table has no runtime-aware filtering.

The product runtime vocabulary has three values: GitHub, software-factory and BYOC. The job subsystem already models all three, while the start-run contract for agentic runs currently exposes only the two locally implemented launch modes. That distinction matters: this issue must expose a read-time runtime without making BYOC startable, changing selection, or creating a second source of truth.

The global Runs page reads `/api/runs?range=30d`, scopes and filters the returned rows in the browser, then sorts and groups them. The overview is not paginated. The separate connection-scoped `/api/connections/:id/runs` read is paginated and returns the same run identity through a smaller row shape, so its runtime field must stay compatible.

## Goals

- Add a nullable, backward-compatible runtime projection to run read DTOs, derived only from the existing run `workMode`.
- Use one shared three-value runtime definition for GitHub, software-factory and BYOC, while leaving the two-value start-run contract unchanged.
- Add a labeled Runtime column to active and recently finished runs, with text-visible badges for all known values and a neutral Unknown value.
- Add an accessible All/GitHub/software-factory/BYOC filter that composes with existing filters and sorting and is reflected in the URL.
- Preserve current filtering scope: apply runtime filtering to the complete Runs overview before partition and sorting; do not introduce pagination or server-side filtering.
- Cover known values, unknown and missing values, filter intersections, clearing, keyboard accessibility and the additive API response.

## Non-goals

- Changing runtime selection, run scheduling, execution adapters, availability or the run state machine.
- Making BYOC launchable from the current start-run endpoint or changing the persisted run schema.
- Redesigning the Runs page, adding server-side pagination, or replacing the existing stage/facet controls.
- Changing runtime labels elsewhere in the portal, such as run launch or settings.
- Duplicating runtime state in SQLite or deriving it from sessions, providers or UI text.

## Approach

### One read-time runtime contract

Promote the existing three runtime ids used by jobs into a generic shared runtime definition: `github_managed`, `factory_managed` and `byoc`. Keep the jobs API and the current two-value start-run type behavior compatible, but let run read DTOs expose an additive nullable `runtime` field. A small normalizer maps the durable run `workMode` to that value and returns `null` for missing or unrecognized input.

The overview builder and the paginated run-row builder both use that normalizer, so no caller has to infer a runtime independently. The existing `workMode` field remains in each DTO for compatibility and remains the only persisted source. No migration or execution-path branch is required.

### Runs table and filter

Add presentation helpers beside the existing run labels. Runtime ids map to visible labels `GitHub`, `software-factory` and `BYOC`; null or unrecognized values map to `Unknown`. The table renders one text badge in every active and recently finished row. Badge text, not color, identifies the value.

Initialize one runtime filter from the `runtime` URL query parameter. The native labeled select offers All, GitHub, software-factory and BYOC; because the current filters are single-value/toggle controls rather than multi-select facets, this filter remains single-select. Changing or clearing it updates the current URL with `history.replaceState` while preserving unrelated parameters. Filtering occurs in `filterAndSort` before grouping, and therefore combines with repository scope, stage, Needs you, failed checks, review rounds, text search and every sort. Unknown rows are eligible only when the control is All.

The global overview is complete rather than cursor-paginated, so its filtering covers every returned row without a new endpoint. The paginated connection row shape receives the same runtime field so loaded pages are forward-compatible with this presentation contract.

```mermaid
flowchart LR
  stored[("runs.work_mode")] --> normalize["Shared runtime normalizer"]
  normalize --> overview["Run overview DTO runtime: nullable"]
  normalize --> page["Paginated run-row DTO runtime: nullable"]
  overview --> pageState["Runs page state"]
  url["?runtime=..."] <--> pageState
  pageState --> predicate["Scope + runtime + existing filters"]
  predicate --> sort["Existing sort"]
  sort --> groups["Active groups + recently finished"]
  groups --> column["Runtime header + text badge"]
```

### Verification

The contract piece will test all three canonical ids, missing and unknown normalization, schema compatibility, existing start-run rejection and both overview and paginated row projections. The UI piece will extend the existing Svelte browser tests with active/finished Runtime headers, all labels, Unknown rendering, AND composition with other controls, URL synchronization, clearing and native select accessibility. It will also capture matching before/after Runs screenshots for the implementation pull request and show a known runtime badge plus a non-default filter in the after image.

## Risks

- **A second runtime source could drift from the persisted run.** Derive the new response field only from `workMode`, keep `workMode` in the DTO, and do not add a database column or editor.
- **Widening a generic runtime type could accidentally enable BYOC launch.** Keep start-run, availability and defaults on their existing two-value enum; expand only the shared read/presentation value.
- **Unknown or legacy data could disappear when a specific runtime is selected.** Normalize it to null, render Unknown, include it under All only, and test the missing/unknown path explicitly.
- **URL state could overwrite repository, stage or other query state.** Mutate only the `runtime` key in the current query and use the existing shell location notification pattern.
- **A compact badge could communicate only by color.** Always include visible text, use a neutral style for Unknown and cover names with role-based component assertions.

## Pieces

The first piece establishes the additive read contract and shared normalization. The second depends on that typed contract, then integrates the column, URL filter, component coverage and visual evidence.

```json
{
  "schemaVersion": 2,
  "issueNumber": 131,
  "summary": "Derive a nullable managed runtime from each run's existing workMode, expose it consistently on overview and paginated run DTOs, and add an accessible Runtime column and single-select URL-backed filter to the Runs page without changing execution or launch behavior.",
  "goal": "Show and filter every run by GitHub, software-factory or BYOC while handling missing values as Unknown and preserving all existing run behavior.",
  "nonGoals": [
    "Do not change runtime selection, scheduling, execution, availability or the run state machine.",
    "Do not make BYOC a startable agentic-run mode or modify the persisted run schema.",
    "Do not add server-side pagination or redesign the Runs page."
  ],
  "constraints": [
    "The durable source remains the existing run workMode; the new runtime field is a derived read projection.",
    "Keep the existing workMode field and start-run response contract backward compatible.",
    "Use AND semantics with current scope, filters and sorting; unknown runtimes appear only under All.",
    "Use the repository's Svelte browser tests, TypeBox contracts and pinned npm commands."
  ],
  "risks": [
    {
      "risk": "A generic three-runtime type could leak into run launch and enable behavior this issue does not implement.",
      "mitigation": "Keep launch, options and persisted-run types on the existing two-value contract and widen only read/presentation types."
    },
    {
      "risk": "A duplicated UI mapping could drift from the API runtime ids.",
      "mitigation": "Use one shared canonical runtime tuple and normalizer, with one typed label/options map in the runs presentation module."
    },
    {
      "risk": "An unknown runtime could crash rendering or vanish from the list.",
      "mitigation": "Normalize unknown and missing input to null, render the neutral text Unknown, and include it only when the All filter is selected."
    },
    {
      "risk": "Runtime URL synchronization could erase another Runs filter or break browser navigation.",
      "mitigation": "Replace only the runtime query key in the current URL and notify the existing shell navigation state without remounting."
    }
  ],
  "pieces": [
    {
      "id": "expose-run-runtime",
      "title": "Expose a normalized managed runtime in run reads",
      "scope": "Add a generic shared runtime definition containing github_managed, factory_managed and byoc plus a null-safe normalizer, while retaining an alias/behavior for the jobs schema. Add a nullable runtime field to both the overview run DTO and paginated run-row DTO, derive it only from the existing run.workMode in control-room and paged row builders, and preserve workMode. Keep launch/options/persistence on their existing two values. Extend schema and server read tests for all three normalized values, missing or unknown input, DTO compatibility and proof that startRun still does not accept BYOC.",
      "targetPaths": [
        "src/shared/runtimes.ts",
        "src/shared/runtimes.test.ts",
        "src/shared/jobs-schema.ts",
        "src/shared/api/schemas.ts",
        "src/shared/api/schemas.test.ts",
        "src/server/runs/control-room.ts",
        "src/server/runs/control-room.test.ts",
        "src/server/runs/reads.ts",
        "src/server/runs/reads.test.ts"
      ],
      "acceptanceChecks": [
        "The overview and paginated run DTOs each expose nullable runtime derived from existing workMode.",
        "github_managed, factory_managed and byoc normalize to distinct canonical runtime values; missing or unknown input normalizes to null.",
        "The original workMode field and all existing job/start-run behavior remain valid; startRun still rejects BYOC.",
        "Shared, schema and server read tests cover all known values, null input, unknown input and both response shapes without a migration."
      ],
      "verification": [
        "npx vitest run src/shared/runtimes.test.ts src/shared/api/schemas.test.ts src/server/runs/control-room.test.ts src/server/runs/reads.test.ts",
        "npm run check"
      ],
      "dependsOn": [],
      "visualEvidenceRequired": false
    },
    {
      "id": "add-runtime-controls",
      "title": "Add the Runtime column and Runs filter",
      "scope": "Use the new DTO contract and shared ids in the runs presentation layer to add typed labels and a neutral Unknown fallback. Add a Runtime scope=col header and text badge to active and recently finished tables, plus a labeled native select with All, GitHub, software-factory and BYOC. Initialize from and replace the runtime URL query key, clear it for All, and apply the predicate with existing scope/search/facets/stage before current sorting and grouping. Reuse the normalized field in the paginated connection list without redesigning that list. Extend focused browser tests for labels, Unknown, AND behavior, sort/filter coexistence, clearing and keyboard/accessibility; capture matching before/after evidence.",
      "targetPaths": [
        "src/web/runs/labels.ts",
        "src/web/runs/labels.test.ts",
        "src/web/runs/ActiveRuns.svelte",
        "src/web/runs/ActiveRuns.test.ts",
        "src/web/runs/RunsPage.svelte",
        "src/web/runs/RunsPage.test.ts"
      ],
      "acceptanceChecks": [
        "Active and recently finished tables have a properly scoped Runtime header and text-visible GitHub, software-factory or BYOC badge per run.",
        "Missing and unknown runtime values render Unknown without error and appear only when All is selected.",
        "The labeled native control lists All, GitHub, software-factory and BYOC, is keyboard operable and can restore the full list when cleared.",
        "Runtime filtering intersects with scope, search, stage and existing facets, and filtering occurs before the existing sort and grouping behavior.",
        "Changing the runtime filter preserves unrelated URL parameters; clearing removes only the runtime parameter.",
        "Component tests cover active/finished rendering, each known label, Unknown, filter composition, URL state and clearing.",
        "Before and after screenshots from the same viewport and fixture show the added Runtime column and a non-default filtered state, with captioned pull-request evidence."
      ],
      "verification": [
        "npx vitest run --config vitest.ui.config.ts src/web/runs/labels.test.ts src/web/runs/ActiveRuns.test.ts src/web/runs/RunsPage.test.ts",
        "npm run check",
        "npm test",
        "npm run coverage && npm run build"
      ],
      "dependsOn": [
        "expose-run-runtime"
      ],
      "visualEvidenceRequired": true
    }
  ]
}
```
