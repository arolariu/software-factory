---
status: proposed
date: 2026-12-06
supersedes: []
superseded_by: []
amends: ["0014", "0015"]
amended_by: []
---

# Edit work items through host capabilities and keep AI assistance field-scoped

Issue editing is a capability-driven owner operation. The host provider declares
editable fields and allowed values, the server writes one sparse patch with a
revision guard through an `update_work_item` effect, and the portal renders no
field whose host capability is absent. Whole-draft generation remains the
existing structured drafter; field generation is a separate lightweight,
one-field, one-turn path. A shared browser component owns the interaction for
both, but the create or edit parent decides when a returned result is applied.

## Context

- The Issues page currently supports read-only expansion, GitHub work-item
  creation, and full-draft Generate/Enhance. The same Svelte component owns AI
  prompt state, network orchestration, loading, and undo.
- Repository providers already normalize GitHub and Azure DevOps reads, but the
  provider port does not yet expose edit metadata or update work items. The
  current create write is a GitHub-specific portal implementation.
- ADR 0015 requires one connector per platform, capability-based callers, and
  an effect-ledged `updateWorkItem` operation. Its first caller is intentionally
  left to the feature that needs it.
- GitHub and Azure DevOps expose different issue/work-item fields, option
  cardinalities, and concurrency controls. Labels and assignees must not be
  invented by browser text or model output.
- The existing full drafting pipeline adds recent issue titles, repository
  documents, label canonicalization, visual-evidence guidance, and correction
  behavior. Running all of that for a single title or label set makes the field
  action substantially slower than necessary and increases the chance that a
  result changes unrelated content.
- ADR 0014 requires offline, tool-less drafting. ADR 0023 requires context from
  issue text and model output to remain fenced and schema-checked.
- The owner must review generated text before a published issue is changed.
  This is especially important in an edit dialog that already contains unsaved
  manual changes.

## Decision

1. A provider MUST expose a normalized issue-edit descriptor for a live issue:
   expected revision, editable field names, generation-capable field names,
   current normalized values, and server-authoritative choices for constrained
   values. A closed issue has no update capability.
2. The portal MUST NOT hardcode host fields, valid labels, or assignable users.
   The browser renders only fields and choices in the descriptor and uses
   generic value models rather than provider names.
3. Issue updates MUST use one sparse patch endpoint. The request names the
   connection, issue key, observed revision, owner request id, and only values
   that differ from the dialog baseline. Unknown, unsupported, empty-patch, or
   invalid values are rejected before a host write.
4. Every issue update MUST go through the host provider and the established
   external-effect lifecycle. The factory reserves one `update_work_item`
   effect, checks the provider's current revision, performs one provider update,
   verifies the fresh reference and revision, and confirms the effect. A
   request id makes retries/replays deterministic; an uncertain outcome MUST be
   reconciled, never blindly replayed.
5. The provider MUST translate its native concurrency conflict to a stable
   remote-change problem. GitHub's live read-and-compare guard is required;
   where a host supports a native revision test, the provider uses that stronger
   guard as well. A stable precondition is preferred to unconditional patching.
6. Successful updates trigger the existing repository refresh path. Failure
   responses never clear browser edits.
7. Whole-item AI generation keeps the existing request, prompt, schema, result
   contract, optimistic stages, and undo behavior in the create flow.
8. Per-field AI generation MUST use a separate endpoint and implementation. It
   accepts one normalized field and bounded context, uses one focused prompt and
   one Copilot turn, omits the repository-document and recent-issue pipeline,
   and returns one field-specific schema-checked value.
9. Provider-declared choices remain server authoritative for generated output:
   generated labels and assignees resolve by exact normalized identity against
   allowed options. Unknown values are discarded or rejected; they do not
   become free-form model selections.
10. All issue and current-draft text supplied to a drafting request is untrusted
    reference data inside the existing prompt fence. Generated text remains
    schema-checked, and any text later published passes the provider's
    neutralizer.
11. One standalone, host-agnostic Svelte AI-assistance component owns the prompt,
    action, progress, inline error, and result/undo presentation. Its props
    include input prompt, bounded context, loading/error state, and an
    `onResult` callback. Network behavior remains supplied by its caller.
12. The create flow applies a successful whole-item result as it does today. In
    an edit dialog, a whole-item result is a reviewable draft and does not
    replace any value until the owner explicitly applies it. Per-field
    generation changes only that field and retains a previous value for undo.
13. The edit dialog MUST be labelled and focus-trapped, restore trigger focus,
    support keyboard close, confirm unsaved discard, and retain field-local and
    dialog state through generation or save errors.
14. Frontend evidence is part of implementation review: the refactored create UI
    and the edit dialog each reserve before/after capture, attachment, and
    pull-request evidence.

## Alternatives considered

### Hardcode title, description, labels, and assignees in the UI

Rejected. It duplicates host knowledge in Svelte, cannot honor a future host's
extra fields or restrictions, and would expose unsupported controls. The
descriptor is also the correct place to attach allowed selections.

### Read and write directly from `IssuesPage.svelte`

Rejected. Browser access would expose platform authorization and bypass
connection checks, CSRF, normalization, neutralization, revision validation,
and the provider/effect boundary.

### Call an unconditional host PATCH from the portal

Rejected. It can overwrite a remote edit and conflicts with ADR 0015's
reserve/perform/confirm rule. A revision check alone is not a durable
idempotency strategy.

### Reuse full-draft generation for every field

Rejected. It spends time retrieving repository documents and regenerating
title, description, and labels when only one value is requested. Even if the UI
discarded the other values, the broader result would increase latency and risk
of unrelated model changes.

### Let AI output silently replace edit values

Rejected. The owner may have unsaved manual work. Edit-draft generation must
therefore stage a reviewable result with explicit Apply and undo.

### Use one reusable network service instead of a reusable UI component

Rejected as the only extraction. A shared request helper is useful, but the
issue also requires a single accessible prompt/action interaction reused in
create and edit. A host-agnostic component plus parent callbacks keeps those
responsibilities separate.

## Consequences

### Positive

- The portal can edit one open issue without knowing which platform owns it.
- Host metadata is authoritative for field availability and constrained
  selections.
- Sparse, revision-checked updates limit overwrites and preserve unrelated
  fields.
- The effect lifecycle gives request-id replay and recovery semantics instead
  of a blind retry after an uncertain host response.
- Per-field AI generation avoids the full-draft retrieval and response cost and
  naturally preserves the other fields.
- Create behavior remains recognizable while the AI interaction becomes
  reusable and independently testable.
- The edit owner reviews all whole-draft results and keeps an undo point.

### Costs and risks

- The provider contract, wire schema, effect mapping, and tests need one
  normalized field model. A new host field requires an explicit mapping rather
  than an ad-hoc Svelte control.
- GitHub issue updates do not provide the same atomic revision test as every
  host. A live comparison narrows but cannot eliminate a race immediately
  before PATCH; the provider and tests must describe that limitation honestly.
- Adding a second generation path duplicates some model-runtime setup, and its
  prompt, timeout, schema, and failure taxonomy need their own tests.
- Field generation for labels or assignees is only useful to the extent that
  valid option names and current work-item text give meaningful context. The
  UI may omit generation when capability metadata marks that field unsuitable,
  without making the field itself read-only.
- A richer dialog increases focus-management, validation, and unsaved-state test
  surface. Component tests alone are not enough; browser-level keyboard and
  accessibility checks remain required.
- Generated output and host data continue to cross the B4/B6 trust boundaries.
  Prompt fences, strict schemas, bounded inputs, and connector neutralization
  mitigate rather than eliminate prompt-injection risk.

## Amendments

None.

## References

- [ADR 0014: offline work-item drafting](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md)
- [ADR 0015: one connector per platform](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md)
- [ADR 0023: untrusted agent and platform text](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
- [Connectors and Azure DevOps design](../../superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md)
- [Factory-managed runtime and work-item drafting design](../../superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md)
- [Threat model](../../architecture/threat-model.md)
- Issue #87: add issue edit dialog and reusable AI generation to the Issues tab
