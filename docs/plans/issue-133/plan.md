# Consolidate factory agent skills and add a merger skill

## Problem

The three release-provided Agent Skills are generated inline in
`src/server/capabilities/builtins.ts`. They repeat the same trust, output-format,
tool and escalation guidance, while each role also needs distinct behavior.
Their current tests assume exactly three built-ins and repeat a broad field list
for every skill. There is no built-in skill for the bounded conflict-resolution
phase that the run engine calls the resolver and the owner-facing model setting
calls the merger.

Skills are Agent Skills stored and versioned by the capability store. Only BYOC
sessions receive stored skills; GitHub-managed and factory-managed runs retain
their runtime-owned instructions. The existing loadout contract has the roles
`planner`, `implementer` and `reviewer`; resolver is a session phase, not a
fourth loadout role. A change for issue #133 therefore must improve the
release-provided skill bytes without inventing a new runtime or loadout model.

## Goals

- Preserve planner, implementer and reviewer responsibilities while making the
  inputs, output contract, completion criteria and stop conditions explicit.
- Define common authoring guidance once in `builtins.ts`, then render each
  independently usable skill with only the common and role-specific text it
  needs.
- Make the combined planner, implementer and reviewer bodies measurably
  smaller than the audited baseline without weakening trust or scope rules.
- Add `factory-merger` as a release-owned, versioned, selectable built-in in
  the existing skill store and packaging path.
- Cover merge preconditions, base synchronization, semantic conflict
  resolution, escalation, final merge verification and prohibited actions.
- Update the built-in validation and documentation that enumerate shipped
  skills, without changing the run state machine or merge ownership.

## Non-goals

- No new runtime, orchestration phase, database table, provider API or automatic
  merge.
- No fourth role in the default-loadout schema and no change to the existing
  `resolver` session role.
- No changes to run-owned merge authorization, effect-ledger behavior or the
  owner's final merge action.
- No unrelated skill behavior, UI feature or runtime prompt redesign.

## Approach

Audit the existing skill bodies and tests together. Introduce small authoring
helpers for the common sections that are identical or structurally identical:
trusted inputs, untrusted issue/PR data, tools, safe failure handling and
completion. Keep final `SKILL.md` files self-contained because any built-in can
be selected, duplicated or pinned independently. Do not extract runtime-loaded
extra files: the Agent Skills parser already versions the rendered skill bytes
and independently delivered skills cannot depend on a sibling file at runtime.

Rewrite each role with the existing frontmatter and five-section shape,
`When to use`, `Steps`, `Format`, `Tools` and `Never`. Planner completion is a
validated submitted plan; implementer completion is scoped changes with passing
checks and no unresolved in-scope findings; reviewer completion is a verdict
for the reviewed head SHA. Missing context, ambiguous scope, unavailable tools,
failed checks and out-of-scope defects stop in role-appropriate ways.

Add `factory-merger` through the same `builtIn()` factory and `builtInSkills`
list. It is available in Settings and to BYOC loadouts exactly like the other
built-ins; its presence does not create a new role or override the owner's
merge decision. The skill requires review/check/draft preconditions, follows
the target repository's documented strategy, merges the base branch into the
work branch for synchronization, inspects semantic conflicts on both sides,
re-runs checks and stops on ambiguous or failed validation. It never force-
pushes the base branch, bypasses checks or discards another change. Final merge
uses the repository-approved method and verifies the resulting base and pull
request state.

```mermaid
flowchart LR
  audit["Audit three role skills and tests"] --> common["Single shared authoring guidance"]
  common --> compact["Concise planner / implementer / reviewer SKILL.md bodies"]
  common --> merger["factory-merger SKILL.md body"]
  compact --> seed["Release built-in seed set"]
  merger --> seed
  seed --> store["Skill store, Settings and selectable BYOC loadouts"]
  store --> verify["Parser, size, tool and loadout tests"]
  verify --> docs["README and architecture/spec enumerations"]
```

## Risks

- A smaller skill could omit a safety invariant. Mitigation: retain tests for
  untrusted platform text, read-only planner/reviewer behavior, scope control,
  formats and exact tool names, then review the rendered bodies.
- Shared authoring code could make one skill's change affect every role.
  Mitigation: centralize only genuinely shared structure and keep role-specific
  steps and completion criteria in independently tested bodies.
- Adding a merger could be mistaken for automatic or agent-authorized merging.
  Mitigation: the ADR and skill state that the final merge requires the normal
  approved invocation, merge checks and ADR 0026 owner boundary; no run code
  changes.
- The existing loadout model lacks a merger role. Mitigation: seed and
  version the skill through the existing store, keep it selectable in existing
  BYOC loadouts, and do not invent a fourth persisted role in this issue.
- A repository may not state a merge strategy. Mitigation: discover the
  documented or platform-configured strategy, otherwise stop and ask instead
  of assuming one.

## Pieces

The pieces keep the skill authoring and contract first, then register the new
skill against it, and finally align the enumerated release documentation.
Each piece is independently reviewable and leaves runtime orchestration alone.

```json
{
  "schemaVersion": 2,
  "issueNumber": 133,
  "summary": "Consolidate the three release-provided factory role skills through shared authoring, add a self-contained factory-merger built-in, and update focused validation and skill enumerations without changing run orchestration.",
  "goal": "Ship four concise, robust, independently usable factory skills with shared source guidance and complete merge safety instructions.",
  "nonGoals": [
    "No new runtime, orchestration phase, database table or automatic merge.",
    "No fourth persisted loadout role and no rename of the internal resolver session role.",
    "No changes to the run state machine, effect ledger or owner-controlled merge boundary.",
    "No unrelated UI or skill-store feature work."
  ],
  "constraints": [
    "Keep Agent Skills self-contained in existing SKILL.md frontmatter and section conventions.",
    "Skills remain stored, versioned and delivered only through the existing capability/loadout path.",
    "Preserve untrusted-input fencing, scope limits, read-only planner/reviewer rules and exact factory tool names.",
    "Do not add an external dependency; use the existing Vitest and type-check commands."
  ],
  "risks": [
    {
      "risk": "Consolidation removes a role-specific safety or completion requirement.",
      "mitigation": "Render and test each complete SKILL.md body for its preserved format, tool, trust, scope and completion invariants."
    },
    {
      "risk": "factory-merger is interpreted as authorization to merge automatically.",
      "mitigation": "Require normal approval, checks and repository merge strategy, and leave final merge ownership and effects unchanged under ADR 0026."
    },
    {
      "risk": "The skill is added to the store but cannot be found in the normal settings/loadout path.",
      "mitigation": "Add it to the release built-in list and assert it is parsed, listed, versioned and selectable through focused store/module tests."
    },
    {
      "risk": "A vague conflict or undocumented merge strategy causes destructive guessing.",
      "mitigation": "Require both-side semantic analysis and explicit stop/escalation on ambiguity, failed checks or missing strategy."
    }
  ],
  "pieces": [
    {
      "id": "consolidate-role-skills",
      "title": "Consolidate the existing role skills",
      "scope": "Refactor src/server/capabilities/builtins.ts to define common skill authoring guidance once while rendering self-contained planner, implementer and reviewer SKILL.md bodies. Make inputs, outputs, completion, tool failures and escalation concise and explicit; preserve the existing frontmatter, tool names, format fields, scope controls and read-only rules. Update the built-in skill validation to assert the required sections and role-specific invariants and to prove the combined three bodies are smaller than the pre-change audited baseline.",
      "targetPaths": [
        "src/server/capabilities/builtins.ts",
        "src/server/capabilities/skill-store.test.ts"
      ],
      "acceptanceChecks": [
        "Planner, implementer and reviewer retain valid, independently usable SKILL.md content and their required factory tool names.",
        "Common trust, tool and stop guidance has one authoring definition rather than three hand-maintained copies.",
        "Each role names its input, expected output, completion criterion and missing-context/failure behavior.",
        "The combined rendered role-skill body size is measurably below a recorded pre-change baseline, with safety assertions still passing."
      ],
      "verification": [
        "npx vitest run src/server/capabilities/skill-store.test.ts",
        "npm run check"
      ],
      "dependsOn": [],
      "visualEvidenceRequired": false
    },
    {
      "id": "add-factory-merger",
      "title": "Add and register factory-merger",
      "scope": "Add a release-built-in factory-merger skill beside the three role skills, with the same SKILL.md frontmatter and section conventions. Require reviewed/non-draft/green-check preconditions, base synchronization using repository convention, two-sided conflict analysis, build/lint/test revalidation, explicit escalation on ambiguity or tool/check failure, repository-approved final merge verification, and bans on force-push, check bypass and discarded changes. Register it in the existing built-in seed list and update capability-store, module and loadout focused tests so it is parsed, versioned, listed and selectable without adding a fourth persisted role or changing merge orchestration.",
      "targetPaths": [
        "src/server/capabilities/builtins.ts",
        "src/server/capabilities/skill-store.test.ts",
        "src/server/capabilities/module.test.ts",
        "src/server/capabilities/loadouts.test.ts",
        "src/server/http/capability-routes.test.ts",
        "src/server/http/management-routes.test.ts"
      ],
      "acceptanceChecks": [
        "A valid factory-merger built-in is seeded with the release and appears through existing skill APIs and Settings data.",
        "The merger skill covers preconditions, sync, semantic conflict resolution, revalidation, escalation and final merge verification.",
        "The skill explicitly forbids force-pushing the base, bypassing checks and discarding others' changes.",
        "No role schema, database constraint, run transition or provider write path is changed; the skill remains selectable through existing loadouts."
      ],
      "verification": [
        "npx vitest run src/server/capabilities/skill-store.test.ts src/server/capabilities/module.test.ts src/server/capabilities/loadouts.test.ts",
        "npx vitest run src/server/http/capability-routes.test.ts src/server/http/management-routes.test.ts",
        "npm run check"
      ],
      "dependsOn": [
        "consolidate-role-skills"
      ],
      "visualEvidenceRequired": false
    },
    {
      "id": "document-skill-set",
      "title": "Align shipped-skill documentation and fixtures",
      "scope": "Update directly relevant current documentation and fixtures that enumerate release-provided skills, including README, the skill-store architecture/design material and the editable architecture diagram source when it names the built-ins. State that merger is a selectable BYOC skill for the resolver phase, not a new runtime role or automatic owner merge. Adjust only expectations that intentionally reflect the fourth built-in and preserve historical plan/review examples where they are records rather than current manifests.",
      "targetPaths": [
        "README.md",
        "docs/architecture/skill-and-mcp-stores/README.md",
        "docs/architecture/skill-and-mcp-stores/skill-and-mcp-stores-c4.excalidraw",
        "docs/superpowers/specs/2026-11-28-skill-and-mcp-server-stores-design.md",
        "docs/superpowers/specs/2026-11-28-portal-control-room-design.md",
        "src/web/settings/SkillsPage.test.ts",
        "src/web/settings/DefaultLoadouts.test.ts"
      ],
      "acceptanceChecks": [
        "Current user and architecture documentation lists all four release skills and preserves the BYOC-only customization rule.",
        "Documentation distinguishes the merger skill, resolver session phase and owner-controlled final merge.",
        "Affected UI fixtures continue to represent the four built-ins without unrelated visual changes.",
        "No historical plan, unrelated skill, runtime prompt or merge implementation is changed."
      ],
      "verification": [
        "npx vitest run src/web/settings/SkillsPage.test.ts src/web/settings/DefaultLoadouts.test.ts",
        "npm test",
        "npm run coverage",
        "npm run build"
      ],
      "dependsOn": [
        "add-factory-merger"
      ],
      "visualEvidenceRequired": false
    }
  ]
}
```
