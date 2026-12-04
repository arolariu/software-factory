---
status: proposed
date: 2026-12-04
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# New work item enhancement is a bounded, all-or-nothing Copilot turn

The **Issues → `✨ New work item`** flow, including `/issues?new=1`, enhances its inline title, description and label fields through one stateless, schema-checked, tool-less Copilot turn. The factory validates the whole proposal and retries only safe transient or malformed-output failures within one deadline; it never returns a partial proposal and never changes the owner’s New work item composer when enhancement fails.

## Context

The requester identifies the target as the New work item composer reached from Issues or `/issues?new=1`. The issue reports generic, intermittent enhance failures there, but the current checkout contains no AI handler in `IssuesPage.svelte` or backend enhancement route. The page currently has only a direct `POST /api/connections/:id/issues`, and the shared `createIssue` schema contains title, body and labels. There is therefore no existing parser or error layer to repair in this branch; the plan must restore the action at that exact location.

Accepted/proposed architecture already establishes the security and output constraints this flow needs. Drafting uses factory-managed offline Copilot sessions with no tools or customizations; untrusted repository and platform text is fenced; every actionable model result passes a schema; agent text is neutralized before a platform write; and logs, events and DTOs cannot contain prompts, transcripts, tokens or secrets. The existing issue plan parser also demonstrates bounded JSON extraction with a strict TypeBox schema.

The reported behavior requires a narrow restoration and hardening in the inline New work item composer, not a redesign into the larger persisted drafting conversation. In particular, issue #61’s acceptance criteria preserve the current `/issues?new=1` form and need no migration, stored conversation or publish effect. The Skills page and every other Generate with AI surface remain outside scope.

## Decision

1. Enhancement MUST be a stateless request over the shared API contract for the `/issues?new=1` inline New work item composer. It MUST accept that composer’s current editable fields plus the selected connection and MUST NOT create, save or publish anything on a platform.
2. Enhancement MUST run as one tool-less factory-managed Copilot operation. Owner and snapshot text MUST enter the model only as fenced untrusted data.
3. The model result MUST be one complete object with the required fields. Missing, extra, empty, invalid-JSON, out-of-bounds or vocabulary-invalid values MUST fail validation; a partial field update is forbidden.
4. A call MUST have one absolute deadline. Invalid, empty and transient network/provider responses MAY be retried, but the policy MUST be bounded (at most two automatic retries) and use short backoff inside that deadline.
5. Authentication, authorization, quota/rate-limit, owner cancellation and abort failures MUST NOT be retried automatically.
6. The server MUST normalize failures into stable categories, at minimum `invalid_response`, `timeout`, `network`, `auth`, `rate_limit` or `quota`, `cancelled`, and `unknown`. Transport details and source errors MUST remain server-side.
7. Diagnostics MUST include the category, safe raw error summary, attempt count and a bounded redacted response excerpt. They MUST NOT contain credentials, authorization headers, prompts, transcripts, the full draft, or the full model response.
8. User messages MUST be distinct and actionable for every category, MUST be trimmed of leading/trailing whitespace, and MUST state that the draft was left unchanged. The browser MUST map the stable API problem code, not parse server log text.
9. `IssuesPage.svelte` MUST expose the action in the inline New work item composer and replace its form state only after a complete successful response. It MUST guard duplicate activation, clear loading in `finally`, support cancellation and keep the enhance action available after failure.
10. Unit and browser tests MUST mock Copilot. They MUST prove response validation, retry boundaries, deadline behavior, classification/message mapping, state preservation and loading recovery.

## Considered options

- **Implement the full persisted draft/conversation design first.** This would align with proposed ADR 0014 but would add migrations, lifecycle events and publishing recovery unrelated to the reported quick enhancement path. Rejected for this issue; the wider design remains the owner’s future implementation.
- **Trust and parse a provider string in the Svelte form.** Rejected because model output is untrusted and the browser would duplicate validation and expose diagnostic detail.
- **Retry every failure with the SDK’s default behavior.** Rejected because it can multiply quota use and delay actionable auth, quota and cancellation feedback. Retry eligibility is explicit and bounded.
- **Apply valid fields from an invalid proposal.** Rejected because it can silently corrupt the owner’s current draft.
- **Show raw provider errors to make failures diagnosable.** Rejected because provider errors can include sensitive or misleading text. The server logs sanitized details and the browser receives one stable code and message.
- **One tool-less, schema-checked, all-or-nothing enhancement service.** Chosen.

## Consequences

- **Good:** the feature gains a reproducible contract, strict validation, bounded recovery and actionable errors without changing work-item publication.
- **Good:** failures preserve the owner’s work and cannot leak a partial AI result into editable fields.
- **Good:** category and retry behavior become independently testable instead of being embedded in a component handler.
- **Cost:** the server owns an additional short-lived Copilot operation and must sanitize model failures at that boundary.
- **Cost:** only the New work item composer’s Generate with AI action gains this path; the broader proposed draft module, versions and conversations, the Skills page, and other AI flows remain separate or unchanged.
- **Risk:** Copilot/provider error shapes may evolve. A stable boundary classifier and unknown fallback limit this risk, and mocked boundary tests need updating when the SDK changes.
- **Follow-ups:** the implementation pieces in `plan.md`; later persisted drafting work may reuse the parser and categorization but must satisfy ADR 0014’s draft/version/conversation invariants separately.

## Diagrams

```mermaid
flowchart LR
  Form[Create form] -->|current fields| Guard[Single in-flight request]
  Guard --> Service[Enhance service]
  Service -->|timeout and fenced prompt| Copilot[Tool-less Copilot]
  Copilot --> Validate[Strict complete proposal validation]
  Validate -->|valid| Form
  Validate -->|invalid or transient| Retry[Bounded retry policy]
  Retry --> Service
  Retry -->|exhausted or non-retryable| Problem[Stable classified problem]
  Problem -->|safe message| Form
  Service -. sanitised metadata .-> Logs[Server diagnostics]
```

## References

- [ADR 0010: three runtimes](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)
- [ADR 0011: one owner and owner actions](../../adr/0011-one-owner-per-factory-and-every-capability-on.md)
- [ADR 0014: offline drafting](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md)
- [ADR 0023: untrusted agents and platform text](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
- [Threat model](../../architecture/threat-model.md)
- [Factory-managed runtime and drafting design](../../superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md)
- [Issue 61 plan](plan.md)
