---
status: proposed
date: 2026-12-06
supersedes: []
superseded_by: []
amends: ["0010", "0018", "0023"]
amended_by: []
---

# Re-launch a failed conflict-resolution stage with owner guidance

Software Factory treats a failed `resolve-conflicts` stage as a retryable
owner decision. The owner may start one fresh resolver attempt on the same run,
branch, and pull request, with bounded guidance attached to an immutable
attempt record. The request goes through the existing action, effect-ledger,
state-machine, runtime-capability, and prompt-neutralization boundaries.

## Context

- The optional conflict stage already has a mutable run-owned record, bounded
  automatic attempts, a resolver session, validation gates, and a
  `needs_attention` failure state.
- A failed stage currently exposes **Recheck**, which observes existing
  evidence but cannot provide semantic direction or record a distinct guided
  attempt.
- PR #47 had conflicts in the issue-creation UI and its browser test. After
  resolution, a required browser test failed identically on the target-branch
  commit, so the resolver correctly stopped without pushing. The run had no
  way to explain a revised strategy to the resolver and repeatedly reached the
  same failure.
- Existing piece retries carry optional bounded guidance, and prompt builders
  fence owner-provided text as untrusted after fixed rules. Planning and review
  phases must not be changed to consume this new conflict action.
- The merger-model implementation is merged. `runs` pins a nullable
  `merger_model` at admission, reads historical null values as the pinned
  implementer, and the GitHub-managed mention path maps the internal
  `resolver` role to `run.merger.model`. The session starts with
  `modelSource: configured`, while later task observation can attribute the
  provider's actual model.
- ADR 0010 requires one runtime contract and capability-based branching.
  ADR 0018 requires every state change to pass through the run engine and
  every external write to use the effect ledger.
- ADR 0023 requires every platform-bound text to pass a neutralizer and
  untrusted agent input to be fenced. ADR 0026 keeps the final pull-request
  merge owner-initiated.
- The retry feature is built on that concrete merger contract; it does not
  add another model setting, resolve current global defaults, or move model
  ownership away from start-time admission.

## Decision

1. Add one `retry_conflicts` run action to the existing action endpoint. It
   accepts an optional, trimmed guidance string with the same 4,000-character
   limit as a piece retry. Absent and whitespace-only values mean no guidance.
2. Admission remains server-authorized and idempotent. The command reads the
   current run inside a store transaction, applies the action once under the
   request receipt, and rejects it unless the run is a GitHub-managed run in
   a retryable conflict-attention state with a pull request and no active
   resolver.
3. The action is phase-local. It transitions from `needs_attention` to
   `resolving_conflicts`, resets only transient conflict validation evidence,
   and schedules the existing run. It does not recreate plans, pieces, review
   rounds, or earlier-phase effects.
4. A new append-only `run_conflict_attempts` table is owned by the run store.
   A row records an ordered attempt, automatic/owner trigger, normalized
   guidance, the resolver's requested `run.merger.model`, an optional later
   provider-observed model, expected base/head SHAs, state/outcome, safe
   problem code/note, and timestamps. Mutable stage state remains in
   `run_conflict_stages`.
5. Automatic resolver requests and owner re-launches use the same attempt
   history. An owner re-launch retires the failed resolver row, releases
   failed ledger effects only, and uses a new attempt-bound subject. It never
   blindly repeats an in-flight or uncertain write.
6. Before the write, the adapter reads the live open pull request and base
   branch. Missing, closed, unsupported, or changed targets stop with an
   actionable stable error. There is no host git fallback.
7. A retry creates a fresh resolver request rather than following up or
   resuming a previous waiting/failed session. The prompt binds the agent to
   the live head, requires it to discard any local partial work, and says not
   to force-push. Commits already published to the pull request form the new
   starting head and are not rewritten.
8. `conflictResolutionMention` is the single prompt builder. Fixed rules
   appear first; optional owner guidance follows in a bounded, inert
   `owner-guidance` untrusted fence. Guidance cannot replace merge, safety,
   validation, plan-document, or stop rules.
9. Resolver model selection uses the merged resolver-to-merger mapping rather
   than a new policy. `retry_conflicts` records and reserves the pinned
   `run.merger.model` through the existing mention path, including the
   implementer fallback already materialized for historical runs. It never
   rereads `run_defaults`. The existing observation path may update the
   session and attempt with a provider-reported actual model, but that does
   not mutate the run's configured pin or fall back to another role.
10. A failed retry returns to `needs_attention` with a precise safe reason
    and leaves the action available again. A stopped/cancelled run, closed
    pull request, or active resolver never accepts the action.
11. Run detail exposes the owner-entered guidance and bounded attempt history.
    Run activity and server logs expose only safe metadata, such as an
    attempt number and "guidance supplied"; they never receive the request
    body, prompt, transcript, token, raw provider error, or conflict content.
12. Existing lineage, complete-file, marker, required-check, and final
    owner-merge gates are unchanged and remain authoritative after a guided
    retry.

## Alternatives considered

### Reuse Recheck as both validation and re-launch

Rejected. Recheck means observe and validate existing evidence. Overloading it
would hide a new external write and would not provide a natural place for
idempotent guidance history or a disabled running state.

### Overwrite run-level custom instructions

Rejected. Run-level instructions belong to all phases and would cause earlier
planner or implementer requests to see conflict-specific guidance. Mutating
them would also erase the instructions associated with prior attempts.

### Store guidance only in activity

Rejected. Activity is chronological, safe telemetry, not an agent-request
record. Raw owner text is inappropriate there, and metadata alone cannot tell
the orchestrator which guidance belongs to a retry.

### Reuse the failed resolver session

Rejected. A session may be waiting, ended, uncertain, or carrying a partial
workspace. A fresh request with a distinct attempt/effect subject is easier to
bound, reconcile, audit, and validate; resuming can also bypass deterministic
workspace cleanup.

### Reset the PR branch to an old head

Rejected. It could discard published commits, requires a force or rewrite,
and conflicts with the no-force resolver contract. A retry starts from the
current live head and preserves published work, while local uncommitted state
is discarded in the fresh environment.

### Add a generic owner instruction field to every phase retry

Rejected for this issue. It would change planner and reviewer behavior outside
scope and blur which phase owns the guidance. The existing piece-retry
interaction is reused, but the conflict action and attempt record remain
phase-specific.

### Let repeated failures retry forever

Rejected. Manual owner actions remain explicit and visible, and each attempt
consumes the normal stage controls. This avoids an unattended write loop while
allowing the owner to decide how much further guidance and cost is useful.

## Consequences

### Positive

- A resolver failure becomes a recoverable owner decision rather than a dead
  end.
- Each retry is attributable to the same run and PR and retains its own
  guidance, pinned merger, optional observed provider model, heads, and
  outcome.
- Conflict resolution can use human semantic choices without bypassing
  lineage, marker, check, or owner-merge validation.
- Fresh sessions and attempt-bound ledger subjects make repeated attempts
  auditable and restart-safe.
- The existing run/action API and inline retry UX are reused, so planner,
  implementation, and review flows retain their behavior.

### Costs and risks

- A new attempt table and DTO fields add migration, store, and portal surface.
- Owner guidance is privileged context for the resolver even though it stays
  untrusted data; the resolver can still make a semantically wrong but
  mechanically valid choice.
- Displaying owner-entered guidance in run detail requires an authenticated
  owner-only read and careful tests to avoid leaking it to shared telemetry.
- A retry can consume another Copilot session and CI run, so the owner must
  deliberately choose to relaunch.
- Deterministic remote workspace cleanup depends on the resolver request
  being a new session that starts from the bound head; the factory still
  independently validates the published result.
- A resolver retry must not reopen current Settings or reinterpret the run's
  merger pin. Commands, reservations and attempt history must use the same
  `run.merger` value while keeping provider attribution distinct.

## Follow-ups

The implementation must update the data-model, M1 and S5 diagrams, architecture
overview, runtime capability/contract documents, and glossary/ADR references
where retry history or owner guidance adds new terms. It must add focused
server and Svelte browser tests for idempotency, prompt injection, attempt
history, deterministic cleanup, phase-only state transitions, missing-target
handling, repeated failure, historical merger fallback, and configured versus
provider-reported model attribution.

The final pull-request description must include the PR #47 root-cause analysis,
actual implementation changes, the ADRs touched, and command evidence. The
pull request remains a draft.
