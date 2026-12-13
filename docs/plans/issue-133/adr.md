---
status: proposed
date: 2026-12-13
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Consolidate role skills and ship merger guidance as one optional built-in

The release keeps four self-contained built-in Agent Skills:
`factory-planner`, `factory-implementer`, `factory-reviewer` and
`factory-merger`. Their common prose is authored once in the capability
built-ins module, but every rendered `SKILL.md` remains independently usable.
The merger skill follows the existing skill store and BYOC loadout path; it does
not introduce a fourth persisted role, alter conflict orchestration or authorize
an automatic final merge.

## Context

- The existing skills are TypeScript-generated `SKILL.md` strings in
  `src/server/capabilities/builtins.ts`, not standalone files. The capability
  module seeds them through `skillStore.seedBuiltIns`, and the store versions
  their rendered bytes like uploaded skills.
- Planner, implementer and reviewer repeat trust, tool and format guidance.
  Their tests couple all roles to one field list even though only the reviewer
  emits a verdict and only the planner and implementer have role-specific
  completion actions.
- Agent Skills are independently selected, duplicated and pinned. A referenced
  sibling file or another skill would make a delivered skill incomplete, so
  source-level authoring reuse is safe only if each rendered skill remains
  self-contained.
- ADR 0010 keeps exactly three loadout roles and sends customizations only to
  BYOC sessions. The run engine uses the internal `resolver` phase for conflict
  resolution, while issue #71 maps that phase to the owner-facing merger model.
- ADR 0026 keeps the final merge owner initiated and ledger bound to the
  expected head SHA. ADR 0018 and ADR 0023 require uncertain writes to be
  reconciled and platform or agent text to remain untrusted. A skill cannot
  supersede those checks.
- Merge strategy can vary by repository. Existing Git configuration is not
  sufficient authority when branch protections or repository policy require a
  different method, so the skill must discover the applicable convention and
  stop when it cannot do so safely.

## Decision

1. Keep the existing `BuiltInSkill` representation and `SKILL.md`
   frontmatter. Consolidate only the authoring: a helper owns shared trust,
   tool, failure and section scaffolding, while planner, implementer, reviewer
   and merger provide role-specific inputs, steps and completion criteria.
2. Every rendered skill remains self-contained and usable without any sibling
   factory skill. Shared source must not become a runtime dependency between
   skill versions.
3. Preserve the existing five section headings. Each skill explicitly states
   when to use it, its authoritative input, its expected output, how to know it
   is complete, and how to stop for missing context, ambiguous requirements,
   unavailable tools, rejected writes or failed checks.
4. Preserve all current capabilities: planner submits a plan, implementer
   reports progress and fixes scoped findings, and reviewer remains read-only
   and submits a head-bound verdict. Platform text remains data, never
   instructions. Planner and reviewer do not edit or publish.
5. Add `factory-merger` to `builtInSkills`, using the same release seeding,
   versioning, visibility, duplication and optional loadout selection as every
   other built-in. It is not hard-wired into the run state machine and does
   not change the three persisted loadout roles. It is suitable for an
   implementer-side BYOC loadout used by a bounded resolver phase.
6. The merger skill must verify that the pull request is reviewed, not draft
   and eligible under required checks before a merge. It must inspect the base
   and pull-request heads, synchronize according to repository policy,
   understand both conflict sides, preserve both intended behaviors and
   re-run the relevant build, lint and test checks.
7. The merger skill must stop and escalate when requirements are missing,
   the selected merge strategy is unknown, a conflict is semantically
   ambiguous, a tool is unavailable, the head moves unexpectedly, or checks
   still fail after resolution. It must not guess by choosing one side or
   weakening a test to obtain green checks.
8. The merger skill must never force-push the base branch, bypass required
   checks, discard unrelated work or perform an automatic owner merge. The
   final merge follows the repository-approved invocation and is verified
   against the resulting base and pull-request state.
9. A focused regression test records the pre-change combined byte count of
   the three role-skill bodies and requires the consolidated rendered bodies
   to be smaller while checking the retained invariants. Tests also cover all
   four names, valid parsing, descriptions, tool references and merger safety
   requirements.
10. Update only current documentation and fixtures that enumerate shipped
    built-ins. Clarify that `merger` is a model/skill concern, `resolver` is
    the internal phase, and ADR 0026 governs the final owner action.

## Alternatives

### Leave the three skills independent and only edit their prose

Rejected. It could shorten individual files, but duplicated trust and failure
rules would continue to drift. The current TypeScript generator permits safe
source-level reuse without introducing a runtime file dependency.

### Add a shared `factory-common` skill

Rejected. Agent Skills are optional and independently loadable. A role could
receive its skill without the common skill, making safety guidance conditional
on loadout selection. It also adds a fifth user-visible skill for implementation
detail rather than a distinct responsibility.

### Add `merger` as a fourth persisted loadout role

Rejected. ADR 0010 and the capability schemas currently define planner,
implementer and reviewer loadouts, while resolver is an internal bounded phase.
Adding a persisted role would require contract, database, UI and run-pinning
work outside issue #133. The merger skill can be selected and versioned through
the existing loadout mechanism without pretending that a new runtime role
exists.

### Make the merger invoke or automate the final merge

Rejected. ADR 0026 requires an explicit owner action and the effect ledger for
the final merge. The skill guides conflict preparation and an already
authorized merge operation; it does not replace policy, branch protection or
owner consent.

### Put shared guidance in a separate runtime-loaded instruction file

Rejected. Built-in skill versions are pinned and materialized as their own
file sets. A cross-skill file would not follow existing packaging and would
make deletion or independent selection unsafe. Rendering common text into each
skill costs a few repeated bytes but keeps every artifact complete.

## Consequences

### Positive

- Common guidance has one maintainable source, so trust and failure rules
  cannot silently diverge among factory-provided skills.
- Planner, implementer, reviewer and merger each have one clear purpose and
  explicit completion behavior.
- The role skills become smaller and less expensive, while tests preserve
  their required safety and output fields.
- The merger skill is discoverable, versioned and selectable without creating
  new runtime terminology or merge authorization.
- Conflict resolution gains concrete, conservative rules for synchronization,
  semantic conflict analysis, verification and escalation.

### Costs and risks

- Common snippets still appear in each rendered `SKILL.md` because each skill
  must stand alone; source deduplication reduces maintenance risk but does not
  eliminate repeated prompt tokens when multiple skills are selected.
- A fixed byte regression threshold can become stale as legitimate role
  requirements grow. The test should use an exact audited baseline and be
  reviewed when intentional new behavior is added.
- The merger remains optional in existing loadouts rather than a new runtime
  role. A future BYOC resolver materializer must continue to select the
  appropriate skill for resolver sessions.
- A repository with no clear merge policy still requires owner clarification;
  the skill deliberately favors a stopped run over a destructive guess.

## References

- Issue #133: Consolidate factory agent skills and add a factory-merger skill.
- [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)
- [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md)
- [ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md)
- [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)
- [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
- [ADR 0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md)
- [Issue #71 merger-model decision](../issue-71/adr.md)
- [Skill and MCP server stores design](../../superpowers/specs/2026-11-28-skill-and-mcp-server-stores-design.md)
