# Issue 61 plan: harden “Generate with AI” on New work item

## Problem

This plan targets the exact flow the requester named: **Issues → `✨ New work item`**, including the `/issues?new=1` entry from the Overview page. That action opens the inline `✨ Create work item` composer with Repository, Title, Description and Labels fields. The “Generate with AI” action is to live in and enhance that composer, not in the wider proposed draft editor and not in the Skills page.

The issue reports an intermittent “Generate with AI” failure in that composer, with a generic message, trailing whitespace, and no useful recovery guidance. PR #54 added the feature to current `main`: `IssuesPage.svelte` posts the composer to `POST /api/connections/:id/issues/draft`; the route calls `work-item-draft.ts`; a tool-less offline Copilot session returns JSON; and one correction turn is made when parsing or schema validation fails. The plan therefore hardens the real path rather than recreating it.

The intermittent cause cannot be narrowed to one provider event without production diagnostics, because `work-item-draft.ts` records no classified failure details. The code does expose concrete failure-amplifying causes:

- `draftWorkItemWithClient` reduces every failure after an invalid first and correction response to `PROVIDER_ERROR`; the initial and outer timeouts are generic `Error`s, and `createWorkItemDrafter` maps every non-`ApiFailure` SDK/runtime error to the same `PROVIDER_ERROR`.
- The existing retry covers malformed model output only. Network/provider exceptions, runtime startup failures and timeout-shaped failures are not classified or retried according to category.
- The portal catches every remaining `PortalReadError` and ordinary fetch/abort failure in one branch, so invalid output, timeout, network failure, cancellation and unknown provider failure all become the reported generic sentence. Auth, concurrency/rate and input messages also omit the unchanged-draft sentence.
- `draftWorkItemWithClient` safely delays state replacement until validation succeeds, but its parser silently filters unknown labels and accepts objects with unspecified extra fields; the current shape validation does not reject every invalid output explicitly.
- No drafting diagnostic is logged at the service boundary. The generic API problem intentionally contains no raw cause, so the browser cannot diagnose the source and the server has no category or sanitized response context to inspect.

## Goals

- Keep PR #54’s Generate/Enhance action and existing `POST /api/connections/:id/issues/draft`; harden that route and service rather than adding a parallel endpoint or form.
- Classify invalid output, timeout, network/provider, authentication/authorization, and rate-limit/quota failures without exposing secrets or the complete draft.
- Return distinct actionable problem details and provide matching portal messages which end cleanly and always say the draft was left unchanged.
- Validate the complete proposal before applying any field, retry only transient or malformed output failures a bounded number of times, and enforce a turn timeout.
- Preserve the owner’s title, description and labels on every failure, reset loading in `finally`, reject duplicate concurrent enhance requests, and leave the action available to retry.
- Record a category, safe raw failure class/message, attempt count and a bounded sanitized response excerpt for server diagnostics.
- Cover the parser, retry policy, classification/message mapping, API behavior and portal loading/retry behavior with mocked Copilot calls.

## Non-goals

- Redesigning the New work item form, prompt, preview, Undo action or existing create request. Changes are limited to hardening the current AI action, diagnostics and recovery state.
- Changing the Skills page or another “Generate with AI” flow.
- Introducing draft tables, stored conversations, run states, publishing effects, migrations or platform-side writes during enhancement.
- Retrying authentication, authorization, quota, cancellation or explicit owner aborts.
- Applying a partial proposal, showing the raw model response in the browser, or logging prompts, tokens or full draft contents.

## Approach

Keep the existing server enhancement boundary in `src/server/identity/work-item-draft.ts` and the existing route. Add a small, testable failure classification contract around the Copilot runtime, `sendAndWait`, response parsing and account/token lookup. Preserve the tool-less session, prompt fencing and neutralization. Tighten the proposal parser so the complete object is validated before any title, body or label is returned: missing, extra, empty, malformed, out-of-bounds or disallowed-label output is an `invalid_response`, not `null` that later loses its reason.

Preserve the existing one correction turn for malformed/empty output and add bounded retry only for transient provider/network failures. Both the correction and transient retry paths must share one absolute deadline and short capped backoff. Authentication, authorization, input validation, local concurrency/rate, quota and cancellation failures stop immediately. The service returns either a complete proposal or a classified failure; it never returns a partly repaired object.

Classified failures cross the existing route as stable problem codes and safe field metadata. The service logs one diagnostic for each failed enhancement with category, redacted raw error message/class, attempt counts, phase and a bounded sanitized response excerpt. It does not log prompts, token values, authorization headers, the full draft, or the full response.

In `IssuesPage.svelte`, keep the existing in-code `aiBusy` guard and atomic `previousDraft`/success replacement, and expose the classified codes through a pure message mapper. Every visible failure, including auth, rate, invalid input and cancellation, is a single trimmed actionable sentence ending with the unchanged-draft sentence. The action remains enabled after failure, `finally` clears `aiBusy`, and the component uses a request-scoped abort signal without replacing loader-wide cancellation semantics. A cancelled or stale response cannot update a closed composer or a different selected repository.

```mermaid
sequenceDiagram
  actor Owner
  participant Form as /issues New work item composer
  participant API as Existing issues/draft route
  participant Service as work-item-draft service
  participant AI as Tool-less Copilot session

  Owner->>Form: Generate with AI
  Form->>Form: Lock concurrent action; keep current fields
  Form->>API: Current prompt, title, body and labels
  API->>Service: Enhance under one deadline
  loop At most 3 attempts, retryable failures only
    Service->>AI: Existing fenced prompt and exact JSON output contract
    AI-->>Service: Text or provider error
    Service->>Service: Parse and validate complete proposal
  end
  alt Valid proposal
    Service-->>API: Complete validated proposal
    API-->>Form: 200 proposal
    Form->>Form: Atomically replace editable fields
  else Categorized failure
    Service-->>Service: Log redacted classified diagnostic
    Service-->>API: Stable category and safe problem fields
    API-->>Form: Problem response
    Form->>Form: Keep fields; clear loading; show actionable retry message
  end
```

## Failure categories and user contract

The existing API contract should add stable draft problem codes mapping to these internal categories:

| Category | Automatic retry | Message guidance |
|---|---:|---|
| `invalid_response` | yes, bounded | AI returned unusable output; retry or shorten the draft |
| `timeout` | no; the absolute deadline has been reached | enhancement took too long; shorten the draft and try again |
| `network` | yes, bounded | check the connection and try again |
| `auth` | no | reconnect/check Copilot access, then try again |
| `rate_limit` / `quota` | no | wait, review quota, then try again |
| `cancelled` | no | request was cancelled; try again when ready |
| `unknown` | no | retry; if it repeats, check diagnostics/support |

Each user message is generated by a pure mapping function, has no leading or trailing blank lines, and appends exactly one unchanged-draft sentence. Internal diagnostic fields are not copied to the UI.

## Risks and mitigations

- **Different failures currently collapse at two boundaries.** Keep classification close to the service call and retain the original safe cause until diagnostics are recorded; the portal should map only stable codes, never raw provider text.
- **Malformed model output could partially overwrite a draft.** Keep the existing atomic UI update and add parser-result tests proving extra fields, empty output and invalid labels cannot produce a proposal.
- **Retries could hide slow failures or multiply quota use.** Enforce one absolute deadline, a low fixed attempt cap, short backoff, and no retry for auth, quota or cancellation.
- **Diagnostics could leak owner text or credentials.** Log metadata and a short redacted excerpt only; test against representative tokens, Authorization headers and draft body content.
- **SDK failures can be shaped differently from ordinary fetch errors.** Normalize only at the service boundary and retain a source error for server logging while exposing stable problem codes.
- **The UI could be retriggered while busy.** Guard the handler in code as well as disabling the button, and release the guard in `finally`.

## Verification plan

Implementation pieces will use the repository’s existing Vitest server/shared suites, Vitest browser mode, Playwright only where the existing flow warrants it, and the existing commands `npm test`, `npm run check`, `npm run coverage`, and `npm run build`. AI clients are mocked; no test calls Copilot or a live platform. The final PR description will record the exact commands and this diagnosis.

## Pieces

```json
{
  "summary": "Harden the Generate/Enhance with AI flow introduced by PR #54 in Issues → New work item (`/issues?new=1`). Keep the existing inline composer, route and tool-less session, but stop collapsing parser, timeout, network, auth, quota and cancellation failures; add strict response validation, bounded retry, sanitized diagnostics and category-specific UI recovery while preserving the draft atomically.",
  "pieces": [
    {
      "id": "draft-failures",
      "title": "Classify draft responses and failures",
      "scope": "Extend the existing `draftIssue` contract without changing its successful title/body/labels shape. Add strict proposal parsing that rejects extra, empty, malformed, out-of-bounds and disallowed-label output, plus small helpers for stable failure categories, retry eligibility and user-message mapping. Leave Copilot execution, API problem emission and component wiring to later pieces.",
      "acceptanceChecks": [
        "Malformed, empty, extra-field and vocabulary-invalid proposals fail with a precise validation reason and no partial value",
        "Every error category has one trimmed actionable message ending with the unchanged-draft sentence",
        "Tests prove only malformed output and transient network/provider failures are retry candidates",
        "The existing success payload remains compatible and the policy permits no retries for auth, quota, cancellation or input errors"
      ],
      "dependsOn": []
    },
    {
      "id": "draft-resilience",
      "title": "Harden the tool-less draft session",
      "scope": "Update `work-item-draft.ts` around the existing offline session. Preserve prompt fencing, no-tools permissions, neutralization and the malformed-output correction turn; add classification for SDK/start/send/timeout failures, bounded retry for transient network/provider failures, one absolute deadline and clean force-stop/disconnect. Authentication, quota/rate, cancellation and invalid input remain non-retryable. Leave problem transport and portal mapping to later pieces.",
      "acceptanceChecks": [
        "Mocked AI tests cover success, correction, transient retry, exhausted retry, timeout and every non-retryable category",
        "No failed or partial response is returned and all attempts stay inside one deadline and attempt cap",
        "The session has no tools and existing owner text is passed only in a fence",
        "A disconnected, timed-out or aborted session is force-stopped and cannot mutate caller state"
      ],
      "dependsOn": [
        "draft-failures"
      ]
    },
    {
      "id": "draft-diagnostics",
      "title": "Expose and log classified draft failures",
      "scope": "Keep the existing `POST /api/connections/:id/issues/draft` and its auth/CSRF checks, but map classified service failures to draft-specific stable problem codes and safe fields. Record category, sanitized source message/class, phase, attempt count and bounded redacted response excerpt at the server boundary. Do not log prompts, tokens, authorization values, full drafts or full model responses, and do not expose diagnostics in the API. Leave `IssuesPage.svelte` mapping to the next piece.",
      "acceptanceChecks": [
        "Route tests prove the successful payload stays compatible and every classified failure becomes a stable draft problem code",
        "Diagnostic tests prove secrets and full draft/model text are omitted while useful category and attempt context remains",
        "Enhancement never writes a platform work item and does not change existing create behavior",
        "Server tests verify existing authorization and unsafe-request protections remain in force"
      ],
      "dependsOn": [
        "draft-resilience"
      ]
    },
    {
      "id": "draft-form-recovery",
      "title": "Make New work item AI recovery actionable",
      "scope": "Update only the existing Generate/Enhance controls in `IssuesPage.svelte`. Reuse the stable problem codes and pure message mapping so invalid response, timeout, network, auth/authorization, quota/rate, cancellation and unknown failures have distinct trimmed guidance ending with the unchanged-draft sentence. Preserve the in-flight guard, loading reset and atomic draft/Undo behavior; add request-scoped cancellation and stale-response protection. Leave Skills and every other flow unchanged.",
      "acceptanceChecks": [
        "Every failure category leaves the idea, title, description and labels unchanged and resets loading",
        "Double activation starts only one request and the owner can immediately try again after a failure",
        "Distinct visible messages cover invalid output, timeout, network, auth, rate/quota and unknown failures with no stray newlines",
        "A complete valid proposal is the only point at which fields and the Undo snapshot are replaced, and stale/cancelled responses do nothing"
      ],
      "dependsOn": [
        "draft-diagnostics"
      ]
    }
  ]
}
```
