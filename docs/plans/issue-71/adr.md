---
status: proposed
date: 2026-12-05
supersedes: []
superseded_by: []
amends: ["0010", "0018"]
amended_by: []
---

# Resolve model the same way as the other run roles, with an implementer fallback

The owner-facing model setting `merger` is the default model for the existing
pre-merge conflict-resolution stage. Internally that stage retains the
`resolver` session role. A run pins the effective merger at start. When a saved
or requested merger is absent, unavailable or no longer present in the model
catalog, the run uses its effective implementer model.

## Context

- Settings and run capabilities currently carry three role choices: planner,
  implementer and reviewer.
- Model-capability resolution already treats a saved value that is no longer
  enabled as unusable and chooses a role-specific fallback rather than failing
  the whole settings read.
- Planner falls back to implementer. Reviewer prefers another enabled model
  family and then falls back according to `pickReviewer`.
- A GitHub-managed run pins its role models at admission. Its optional
  `resolve_conflicts` stage creates a `resolver` session through the existing
  pull-request mention path.
- The resolver currently reserves that session with the Auto placeholder. Its
  observation code then incorrectly associates `resolver` with the
  implementer's configured model, even though resolver work is a separate
  post-review role.
- Conflict resolution is a distinct, bounded pre-merge stage. ADR 0026 keeps
  the final merge as an owner action, and ADR 0018 requires the existing effect
  and reconciliation rules to remain intact.

## Decision

1. Add one fourth role-model choice named `merger` in owner-facing and run
   API shapes. Saved settings use `mergerModel`; per-run and resolved choices
   use `merger`.
2. Keep `resolver` as the internal session role. One explicit mapping resolves
   `resolver` from `run.merger`; planner, implementer and reviewer mappings
   do not change.
3. Resolve merger through the same enabled-model catalog as the other roles.
   An available saved model is the default. An absent, disabled, retired or
   otherwise unavailable saved model falls back to the already resolved
   implementer model.
4. A valid per-run `merger` override takes precedence over the saved default.
   An explicitly requested model that is unavailable is invalid for that
   start, rather than silently substituting the default.
5. Pin the resulting merger on `runs` at admission. Existing runs with no
   merger column value resolve to their pinned implementer, and changing
   Settings never mutates an active or historical run.
6. Persist a nullable `merger_model` in `run_defaults` and `runs` with a
   forward-only timestamped migration. Null is meaningful for backwards
   compatibility and is resolved in application code, not by a destructive
   migration rewrite.
7. Settings and Configure run render merger with the same model catalog and
   unavailable-model presentation as the other role controls.
8. When the conflict phase reserves its resolver request, it records
   `run.merger.model` on that session. A provider-reported task model may replace
   the recorded provider-managed attribution using the existing observation
   mechanism; provider task detail, usage and session output continue to be
   represented in the same schemas.
9. Do not change conflict classification, attempt limits, deadlines, evidence
   checks, effect subjects, reconciliation, capability declaration or the
   owner merge operation. This setting selects a role model only.

## Alternatives considered

### Reuse the implementer model without a separate setting

Rejected for issue #71. It is compatible as the fallback, but it does not let
the owner choose conflict-resolution behavior independently.

### Fall back to the reviewer model or choose another model family

Rejected. Conflict resolution writes code, so its natural fallback is the
model selected to implement changes. Reviewer separation is useful for an
independent verdict, but is not the concern of this stage. It would also make
the merger's behavior unexpectedly depend on reviewer family-selection rules.

### Require every existing and new settings object to have a merger

Rejected. Existing installations have saved settings without this field and
historical runs cannot be retroactively assigned an explicit model. Nullable
storage with read-time fallback is restart-safe and requires no user action.

### Rename the internal `resolver` session role to `merger`

Rejected. The database already constrains and indexes `resolver` sessions,
and the term accurately identifies the conflict-resolution execution role.
Renaming would add migration and API churn without improving model selection.
The owner-facing setting can map to the internal role explicitly.

### Add a separate mechanism only for conflict resolution

Rejected. It would duplicate settings, validation and unavailable-model
handling. Issue #71 requires extending the established planner/implementer/
reviewer pipeline.

### Reuse the planner or reviewer setting dynamically at conflict time

Rejected. That violates the independence requirement and would let a global
settings change after run start alter an active run's model.

## Consequences

### Positive

- Settings, run options and per-run configuration gain one consistent fourth
  model role.
- Existing installations and runs continue without errors or manual
  migration steps.
- The merger is stable for the lifetime of a run because it is pinned with the
  other models at admission.
- Conflict resolution no longer borrows the implementer model implicitly;
  its use of that model is only the documented fallback.
- Planner, implementer and reviewer behavior stays unchanged.
- The model-selection change remains isolated from conflict safety and the
  owner-controlled merge boundary.

### Costs and risks

- The merger addition touches the TypeBox API, one migration, run types and
  run options/store code in addition to Settings.
- A new model role increases the number of fixtures and DTOs that must include
  the fourth value or intentionally exercise its fallback.
- Provider-follow-up sessions may report the model they actually used instead
  of the configured/default placeholder. The portal must continue to
  distinguish the requested run pin from provider-reported session attribution.
- A future runtime with a native conflict capability must implement the same
  resolver-to-merger mapping; no capability is implied merely by adding the
  setting.

## Follow-ups

Implementation must update the run capability matrix, the run engine/runtime
contract wording and directly related model-setting documentation. The
documentation must state that conflict resolution uses the merger setting and
falls back to the implementer, while the final merge remains owner initiated.
