# Add a merger model default for conflict resolution

## Problem

Run defaults already let the owner choose planner, implementer and reviewer
models, and a run pins those choices before it starts. The optional
`resolve_conflicts` stage instead reserves its internal `resolver` session
with GitHub's Auto model and treats it as the implementer when it attributes
the configured model. There is therefore no independent, persistent model
choice for that stage.

The missing path spans the Settings UI, the `runDefaults` API, SQLite,
run-option defaulting and start-time admission, the persisted run snapshot,
the per-run Configure run controls, and GitHub-managed conflict-session
tracking. The owner merge action and conflict detection/revalidation rules do
not need to change.

## Goals

- Add a `merger` model setting beside the existing planner, implementer and
  reviewer settings, using the same catalog and unavailable-model behavior.
- Persist `mergerModel` in run defaults and expose it through the shared API
  contracts without requiring owners to repair existing data.
- Resolve the merger from an enabled saved value; when it is absent or no
  longer enabled, fall back to the resolved implementer model. The same
  fallback applies to a run started with no merger value.
- Let a valid per-run merger choice override the default, pin the resolved
  merger on the run, and keep planner, implementer and reviewer resolution
  unchanged.
- Resolve the internal `resolver` session from the run's merger choice when
  the run enters conflict resolution. Preserve the existing provider-model
  attribution when a provider reports the model it actually used.
- Cover configured, unset, invalid and unavailable merger values, persistence
  across reloads, and the fact that changing merger never changes another
  role's resolved model.
- Update directly related model-setting and runtime-phase documentation.

## Non-goals

- Changing how merge conflicts are classified, how many attempts run, how
  the resolver is validated, or how uncertainty is reconciled.
- Changing planner, implementer or reviewer selection, reasoning efforts or
  same-family behavior.
- Redesigning Settings or Configure run.
- Automatically merging a pull request. Conflict resolution remains before,
  and distinct from, the owner-initiated merge action under ADR 0026.
- Renaming the existing internal session role `resolver`; “merger” is the
  owner-facing model setting, while “resolver” remains the current phase/session
  role.
- Adding conflict resolution to runtimes that do not declare that capability.

## Approach

### Contract, fallback and persistence

Extend the existing `runDefaults`, `runOptions.defaults`, `startRun` and
run-detail TypeBox shapes with the fourth model choice:
`mergerModel` for saved settings and `merger` for resolved or per-run model
choices. Add nullable merger columns with the existing 128-character model
identifier constraint to `run_defaults` and, for run-time pinning, `runs`.
A forward-only timestamped migration backfills neither column with a
synthetic model: missing values are valid and the read/default code applies the
fallback.

Resolve the merger beside `plannerFor` and `reviewerFor` in
`src/server/runs/capabilities.ts`: use the saved or requested merger only when
it is enabled for the selected account and work mode, otherwise use the already
resolved implementer. Admission validates and pins the merger at start. Existing
runs with a null merger column are read as falling back to their pinned
implementer, so changing a later global setting cannot change an active run.

### Settings and per-run override

Add `mergerModel` state, load/save behavior and a “Merger model” select to
`Management.svelte` next to the existing controls. It uses the same `runModelOptions`
helper, catalog account, disabled-model option, loading/error description and
save action as the other role selectors.

Add a merger choice to run options and Configure run. For GitHub-managed
`defaultRunLaunch`, include the merger choice even though implementation and
review follow GitHub's provider-selected follow-up behavior. A configured
`startRun.merger` takes precedence over the saved default and is validated by
the same account catalog used for the other choices. If no merger override is
sent, the server resolves the saved/default merger and pins it.

### Conflict phase model resolution

Keep `resolver` as the session role and continue to use the existing
`mention`/effect-ledger path. Replace the resolver's current shared Auto
reservation and implementer-based attribution with an explicit role-model
resolution:

- planner and implementer/reviewer calls retain their current configured
  models;
- a `resolver` request reserves its session with `run.merger.model`;
- progress observation still permits GitHub's reported task model to replace
  an initial provider-managed choice, as it does for existing PR mentions;
- only the merger path changes, so planner, implementer and reviewer behavior
  remains unchanged.

The change must not duplicate the conflict request, alter its subject/effect,
or bypass conflict capability, head binding, timeout or validation. Focused
tests will assert the model recorded for the resolver request in configured,
fallback, invalid/default and provider-reported cases, alongside the existing
session attribution tests.

```mermaid
flowchart LR
  settings["Settings: planner / implementer / reviewer / merger"] --> defaults["run_defaults<br/>mergerModel nullable"]
  catalog["Enabled model catalog"] --> resolve["Resolve role defaults"]
  defaults --> resolve
  resolve -->|"saved merger available"| merger["Pinned merger model"]
  resolve -->|"unset or unavailable"| fallback["Pinned implementer model"]
  override["Configure run: merger override"] --> admit["Validate start and pin run"]
  merger --> admit
  fallback --> admit
  admit --> run["runs.merger_model"]
  run --> conflict["Conflict stage request<br/>internal role: resolver"]
  conflict --> track["Session/effect tracking"]
  conflict --> validate["Existing head, marker and check validation"]
  validate --> ready["ready_for_review"]
  ready --> owner["Separate owner merge"]
```

## Risks and mitigations

- **An existing saved object has no merger value.** The database column and API
  value are nullable, and the server always resolves a missing or invalid value
  to the pinned implementer rather than rejecting the load.
- **A global setting changes while a run is active.** Start-time admission
  persists the effective merger on the run; later settings changes affect only
  newly started runs.
- **A disabled or retired model remains visible in Settings.** Reuse the
  existing UI behavior that adds the unavailable saved value to the select
  options, while server-side options and start admission fall back or refuse
  an unavailable explicit override exactly as the other roles do.
- **The internal resolver role is confused with the public merger setting.**
  The ADR and code keep a single mapping from resolver to merger and leave
  the session API role unchanged, avoiding a broad rename and migration.
- **Model attribution looks different from provider choice.** The initial row
  records the requested merger, and the existing observation path replaces it
  only when GitHub supplies an actual resolved task model. No prompt,
  transcript or provider error is added to events.
- **Schema and migration changes touch historical runs.** Tests will migrate
  representative pre-change rows, verify nullable/default reads, and ensure
  old run defaults and runs remain loadable.

## Verification strategy

Implementation pieces keep tests beside their modules and use existing Vitest
and Svelte browser tests:

- TypeBox schema and HTTP tests validate `mergerModel` and a `merger` override,
  including null, malformed, too-long and invalid available-model cases.
- Migration and run-store tests prove that a pre-merger defaults row and run
  remain readable and that a saved merger survives a new store instance.
- Capability tests cover enabled saved merger, unset fallback, retired model
  fallback, a valid per-run override, and independence from planner/reviewer
  defaults.
- Settings browser tests verify the Merger select uses the same options/help
  behavior, preserves unavailable saved values, saves and reloads.
- Configure run tests verify the fourth model is included in GitHub-managed
  starts and can be overridden independently.
- Conflict tests verify resolver reservation uses merger, fallback and
  provider-reported attribution without changing the effect subject, retry
  count, head evidence or validation sequence.
- Run the focused suites first, then the existing `npm run check`,
  `npm run test`, and `npm run coverage` under the pinned Node version. If
  implementation requires a build-facing source change, run `npm run build`.

## Pieces

```json
{
  "summary": "Extend the existing role-model settings pipeline with a merger default, persist and pin it with a backwards-compatible fallback to the implementer, expose a per-run override, and make the resolver phase use that pin without changing conflict or merge behavior.",
  "pieces": [
    {
      "id": "model-merger-defaults",
      "title": "Persist and resolve the merger model default",
      "scope": "Extend the shared API, run types, forward-only persistence migration and run store with mergerModel/merger. Resolve an enabled saved merger in run capabilities, fall back to the resolved implementer when it is null or unavailable, validate and pin a merger per-run override ahead of other role choices, and preserve reads of historical rows with no merger value. Update schema, migration, store, capabilities and route tests; do not render new UI or change conflict orchestration in this piece.",
      "acceptanceChecks": [
        "Old run defaults and historical runs without merger data load without repair and resolve to the pinned implementer",
        "A saved and available merger survives persistence and is returned in run options",
        "An absent, disabled or retired merger falls back to the implementer without changing planner or reviewer resolution",
        "A valid startRun merger override wins over the saved default, while an invalid or unavailable override is refused",
        "Schema, HTTP, migration, store and capability tests cover null, configured, invalid and unavailable values"
      ],
      "dependsOn": []
    },
    {
      "id": "show-merger-controls",
      "title": "Add merger controls to Settings and Configure run",
      "scope": "Add a Merger model select to Management.svelte using the existing model options and help-state behavior, include mergerModel in load/save, and extend RunLaunch/run-api so Configure run and default starts carry an independent merger choice. Preserve the existing three role controls and their behavior. Add or update only the existing Settings, run launch and client helper browser/unit tests; leave conflict-session use to the next piece.",
      "acceptanceChecks": [
        "Settings shows Merger beside Planner, Implementer and Reviewer with the same model options and loading/error description",
        "Saving and reloading persists the merger selection independently of the other roles",
        "An unavailable saved merger remains visible with the existing not-available treatment and does not hide the page",
        "Default and configured GitHub-managed launches include the resolved merger, and changing merger does not change the other controls"
      ],
      "dependsOn": [
        "model-merger-defaults"
      ]
    },
    {
      "id": "apply-merger-to-resolution",
      "title": "Use the merger model for conflict resolution",
      "scope": "Map the internal resolver session role to run.merger instead of the implementer/Auto role attribution, while retaining the existing mention/effect-ledger request, capability gate, head binding, attempts, timeout and validation. Permit provider-reported task model attribution to continue as today, update run-detail/usage typing if required, and add configured, unset/fallback, invalid and provider-reported model tests around capabilities and GitHub conflict sessions. Update the directly related runtime capability matrix, run engine/runtime docs and model-setting documentation to state the implementer fallback and owner-merge boundary.",
      "acceptanceChecks": [
        "The resolver session created for a conflicted PR records the run's configured merger model",
        "A historical or unset merger starts with the implementer fallback, and an invalid stored model is resolved before conflict entry",
        "A provider-reported actual model still updates usage/session attribution through the existing observation path",
        "Planner, implementer and reviewer session selection remains unchanged and their existing tests pass",
        "Conflict effect subjects, retries, timeout, evidence checks and owner merge behavior remain unchanged",
        "Documentation names merger as the conflict-stage default and implementer as its fallback"
      ],
      "dependsOn": [
        "model-merger-defaults"
      ]
    }
  ]
}
```
