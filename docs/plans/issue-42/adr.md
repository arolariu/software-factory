---
status: proposed
date: 2026-12-04
---

# Represent open-issue workflow status with repository labels

## Context

Issue #42 adds in-list triage for GitHub work items. The three active workflow values—`backlog`, `todo`, and `in-review`—must remain open and be mutually exclusive. The other actions close an issue with GitHub's `completed`, `not_planned`, or `duplicate` reason; the final action also validates and comments on a duplicate reference.

The repository currently has a Svelte issue list backed by cached issue snapshots from the read-only `repositories` module. It has no GitHub Projects discovery, project-item mutation, or project permission model. GitHub is reached from the factory over REST with the owner's grant, while Azure DevOps uses a separate connector path. The existing close route is only a disabled seam.

This decision must follow the accepted one-owner rule: every external write starts from an explicit owner action and is authenticated and CSRF-protected (ADR 0011). Platform text is untrusted and must pass the connector's neutralizer (ADR 0023, proposed), and the connector/effect-ledger direction in ADRs 0015 and 0018 requires uncertain writes to be reconciled rather than blindly repeated.

## Decision

1. Represent the active values with the exact mutually exclusive labels `status: backlog`, `status: todo`, and `status: in-review`.
2. On synchronization, derive one `workflowStatus` value from those labels. If an existing issue unexpectedly has more than one status label, do not silently claim a single winner; retain an invalid/conflicting state for the capability result and let the next owner-selected status replace all three labels.
3. Before assigning a status, ensure all three labels exist in the repository, then replace the issue's label set while preserving every non-status label. The `PATCH /issues/:number` call carries the final label set and is the atomic part of the change. Label creation, and any race with another simultaneous label editor, remains a recoverable provider operation rather than a silent local fallback.
4. Map closing actions in one tested, shared module: done to `completed`, not planned to `not_planned`, and both duplicate choices to `duplicate`. For duplicate-of, validate a positive safe integer that is not the source issue, resolve it as an issue in the same repository (not a pull request), and create the neutralized comment `Duplicate of #N`.
5. Expose one typed issue-action command from the portal. It carries the action, an idempotency/request id, and the row revision observed by the owner. The API is CSRF-protected, requires a signed-in owner, and independently checks the effective GitHub `issues: write` capability; the browser's availability hint is never authorization.
6. Persist a repository-owned issue-effect record before calling GitHub, then confirm it from the platform response or reconcile it from current issue/label/comment state. A 403, 404, 422, rate limit, timeout, or stale revision becomes a safe problem result. The factory must not blindly repeat a potentially completed close or duplicate comment.
7. After a confirmed write, patch or invalidate only the affected cached snapshot. The open list removes a successfully closed row and updates a status row in place. A later sync remains authoritative.
8. The UI declares the status and close groups from the shared action contract. Closure requires explicit confirmation; duplicate-of uses a labelled modal/dialog with keyboard focus handling; pending controls are disabled to prevent double submission; a failed optimistic update restores the previous row.
9. Action capability is declared per row. GitHub rows with effective write access offer the controls; GitHub rows without it and Azure DevOps rows expose a disabled control or no control with an actionable explanation. The UI never decides platform capability from its route/provider name.

## Alternatives considered

### Use GitHub Projects status fields

Rejected because this repository does not currently discover, cache, authorize, or mutate GitHub Projects. A reliable implementation would add project selection, field-option discovery, item membership, GraphQL permissions, and conflict rules. Issue #42 requires a simple repository-local triage action, and there is no evidence that every connected repository uses one compatible project.

### Keep a status only in the factory

Rejected because the GitHub issue would not expose the state to collaborators, and a reconnect or cache rebuild could lose the status. GitHub remains authoritative for work items.

### Infer active status from ordinary labels or the issue title

Rejected because ordinary repository labels are user-defined, may overlap, and provide no stable contract. The `status:` namespace makes the three values explicit and mutually exclusive.

### Write directly from the Svelte page

Rejected. ADR 0002 keeps all provider calls on the server, and a browser write would expose the owner's token and bypass validation, CSRF, permission checks, neutralization, and effect reconciliation.

### Perform direct, unrecorded GitHub writes

Rejected. It is difficult to recover a timeout between duplicate-comment creation and closure, or to prevent a UI retry from duplicating the comment. The repository module owns a small durable effect record so uncertain outcomes can be reconciled without replaying an untracked side effect.

## Consequences

- The three active values are visible on GitHub, not only in Software Factory, and remain part of ordinary issue label searches.
- Each participating repository gains exactly three reserved status labels when the first status action is used. Their colors are cosmetic and do not affect the state mapping.
- Pre-existing status labels with the exact reserved names are reused. Status changes preserve all unrelated labels, but changes to non-status labels outside the factory can still race with an action.
- A repository without a configured GitHub Project works without special setup. Adding Projects support later would require a migration strategy from these labels and a separate decision.
- Issue action effects need a small repository-owned persistence change and corresponding data-model documentation, but no run state-machine or runtime concept changes.
- Duplicate validation adds a read-before-write, and recovery can show `needs_recovery` or a clear retry-by-owner state instead of promising that a lost response failed.
- Azure DevOps rows stay readable but do not gain unsupported GitHub-specific close reasons or labels. A future Azure DevOps triage capability needs its own state mapping.

