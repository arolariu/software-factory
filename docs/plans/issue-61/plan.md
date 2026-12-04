# Issue 61 plan: harden “Generate with AI” on New work item

## Problem

This plan targets the exact flow the requester named: **Issues → `✨ New work item`**, including the `/issues?new=1` entry from the Overview page. That action opens the inline `✨ Create work item` composer with Repository, Title, Description and Labels fields. The “Generate with AI” action is to live in and enhance that composer, not in the wider proposed draft editor and not in the Skills page.

The issue reports an intermittent “Generate with AI” failure in that composer, with a generic message, trailing whitespace, and no useful recovery guidance. The current branch does not contain the reported enhance handler at all: the Issues page currently collects title, description and labels and posts them directly to `POST /api/connections/:id/issues`. The route and shared schema expose no AI request, and the server has no drafting or response-parsing service for this form.

That gap is the reproducible structural root cause in this checkout: the reported `/issues?new=1` enhance path has not reached this branch, so there is no enhance handler to preserve, instrument or harden. It also explains why the requested safeguards are absent: no schema-checked AI response, timeout, bounded retry, diagnostic classification, loading lock or retry affordance exists around enhancement. The existing architecture proposes the reusable direction for a real path: a tool-less factory-managed Copilot session, a fenced JSON proposal, schema and vocabulary validation, neutralization, and one correction turn. This plan restores that functionality only in the inline New work item composer rather than implementing the wider draft conversation and persistence design.

## Goals

- Add “Generate with AI” to the existing inline New work item composer and back it with one enhancement endpoint whose request and response are shared, validated wire contracts.
- Classify invalid output, timeout, network/provider, authentication/authorization, and rate-limit/quota failures without exposing secrets or the complete draft.
- Return distinct actionable problem details and provide matching portal messages which end cleanly and always say the draft was left unchanged.
- Validate the complete proposal before applying any field, retry only transient or malformed output failures a bounded number of times, and enforce a turn timeout.
- Preserve the owner’s title, description and labels on every failure, reset loading in `finally`, reject duplicate concurrent enhance requests, and leave the action available to retry.
- Record a category, safe raw failure class/message, attempt count and a bounded sanitized response excerpt for server diagnostics.
- Cover the parser, retry policy, classification/message mapping, API behavior and portal loading/retry behavior with mocked Copilot calls.

## Non-goals

- Redesigning the New work item form or the existing create request. The AI action, error area and loading state are additive.
- Changing the Skills page or another “Generate with AI” flow.
- Introducing draft tables, stored conversations, run states, publishing effects or platform-side writes during enhancement.
- Retrying authentication, authorization, quota, cancellation or explicit owner aborts.
- Applying a partial proposal, showing the raw model response in the browser, or logging prompts, tokens or full draft contents.

## Approach

Add a small server-side enhance service next to the work-item create capability. It will use the existing Copilot runtime infrastructure to run a tool-less turn for the inline New work item composer. The service accepts only that form’s current title, description and available label vocabulary, fences the owner text as untrusted, and requires one exact JSON response shape for the same fields. Empty text, missing or additional fields, invalid JSON, invalid field bounds and unknown labels are response failures.

The retry policy will allow at most two additional automatic attempts for a malformed, empty or transient provider/network result, with short bounded backoff and the same overall deadline. Authentication, authorization, quota/rate-limit and cancellation failures stop immediately. The last failure becomes a stable category and safe diagnostic record; no failed attempt mutates caller state. A success is returned as one complete proposal, so the route cannot leak a partial result.

In `IssuesPage.svelte`, the portal will hold a single in-flight promise for the composer’s Generate with AI action, disable that action while it runs, use an `AbortController` for owner/page cancellation, and replace the composer’s title, description and labels only after a complete successful response. In `finally` it clears loading. Every failure maps to one trimmed message in the composer that explains recovery and ends with “Your draft was left unchanged.” The action remains enabled after failure and can be invoked again. Server diagnostics retain no prompt, transcript, token, full body or full model response.

```mermaid
sequenceDiagram
  actor Owner
  participant Form as /issues New work item composer
  participant API as Enhance route
  participant Service as Enhance service
  participant AI as Tool-less Copilot session

  Owner->>Form: Generate with AI
  Form->>Form: Lock concurrent action; keep current fields
  Form->>API: Current title, body and labels
  API->>Service: Enhance under one deadline
  loop At most 3 attempts, retryable failures only
    Service->>AI: Fenced draft and exact JSON output contract
    AI-->>Service: Text or provider error
    Service->>Service: Parse and validate complete proposal
  end
  alt Valid proposal
    Service-->>API: Complete validated proposal
    API-->>Form: 200 proposal
    Form->>Form: Atomically replace editable fields
  else Categorized failure
    Service-->>API: Category, safe detail and diagnostic context
    API-->>Form: Problem response
    Form->>Form: Keep fields; clear loading; show actionable retry message
  end
```

## Failure categories and user contract

The shared implementation contract should expose the following stable categories:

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

- **The reported feature is absent from this branch.** Keep the implementation tied explicitly to `IssuesPage.svelte` and the `/issues?new=1` flow rather than silently treating the planned drafting module as already present; end-to-end browser-mode coverage must prove the Generate with AI action is in that composer.
- **Malformed model output could partially overwrite a draft.** Parse into a temporary strict object and commit to Svelte state only after the complete route succeeds.
- **Retries could hide slow failures or multiply quota use.** Enforce one absolute deadline, a low fixed attempt cap, short backoff, and no retry for auth, quota or cancellation.
- **Diagnostics could leak owner text or credentials.** Log metadata and a short redacted excerpt only; test against representative tokens, Authorization headers and draft body content.
- **SDK failures can be shaped differently from ordinary fetch errors.** Normalize only at the service boundary and retain a source error for server logging while exposing stable problem codes.
- **The UI could be retriggered while busy.** Guard the handler in code as well as disabling the button, and release the guard in `finally`.

## Verification plan

Implementation pieces will use the repository’s existing Vitest server/shared suites, Vitest browser mode, Playwright only where the existing flow warrants it, and the existing commands `npm test`, `npm run check`, `npm run coverage`, and `npm run build`. AI clients are mocked; no test calls Copilot or a live platform. The final PR description will record the exact commands and this diagnosis.

## Pieces

```json
{
  "summary": "Target the Issues → New work item flow (`/issues?new=1`) and its inline Create work item composer. The reported enhance path is absent from this checkout, so add a narrow stateless enhancement service with strict validation, bounded retry and timeout; expose stable classified errors; then add Generate with AI to that composer with atomic updates, draft preservation and retry.",
  "pieces": [
    {
      "id": "enhance-contract",
      "title": "Define and test the enhancement result contract",
      "scope": "Add the narrow shared wire types for the New work item composer fields, strict AI proposal parser, safe field/vocabulary validation, pure error classifier, message mapping, and retry policy helpers. Include unit tests for empty, malformed, invalid, auth, quota, timeout, network, cancellation and unknown errors. Leave the SDK call, route and Issues composer UI to later pieces.",
      "acceptanceChecks": [
        "Malformed, empty, extra-field and vocabulary-invalid proposals are rejected with no partial value",
        "Every error category has one trimmed actionable message ending with the unchanged-draft sentence",
        "Tests prove only malformed output and transient network/provider failures are retry candidates",
        "The contract permits at most three attempts within a single absolute deadline"
      ],
      "dependsOn": []
    },
    {
      "id": "enhance-service",
      "title": "Run resilient tool-less draft enhancement",
      "scope": "Implement the server enhancement service for the New work item composer with the existing Copilot SDK/runtime infrastructure. Build a fenced prompt from its current title, description and label vocabulary, deny tools, enforce a timeout, validate the complete proposal, perform bounded backoff retries, and emit sanitized diagnostics. Leave HTTP transport and Issues composer wiring to later pieces.",
      "acceptanceChecks": [
        "Mocked AI tests cover success, malformed-output repair, exhausted retry, timeout and non-retryable failures",
        "No failed or partial response is returned as a proposal and prompts/tokens/full drafts never appear in logs",
        "The session has no tools and existing owner text is passed only in a fence",
        "One enhancement call has one timeout and never exceeds the configured attempt cap"
      ],
      "dependsOn": [
        "enhance-contract"
      ]
    },
    {
      "id": "enhance-route",
      "title": "Expose classified enhancement problems",
      "scope": "Add the authenticated, origin-checked and CSRF-protected enhancement API for the `/issues?new=1` New work item composer. Validate its shared input, call the enhancement service, return a complete proposal on success, and map classified failures to stable problem codes. Do not persist a draft or publish a work item; leave the `IssuesPage.svelte` interaction to the next piece.",
      "acceptanceChecks": [
        "Route tests prove successful output matches the shared schema and invalid input is rejected",
        "Each classified service failure becomes a stable problem status/code without leaking raw response text",
        "Enhancement never writes a platform work item and does not change existing create behavior",
        "Server tests verify the route is authorized and unsafe-request protections remain in force"
      ],
      "dependsOn": [
        "enhance-service"
      ]
    },
    {
      "id": "enhance-form",
      "title": "Make create-form enhancement recoverable",
      "scope": "Add Generate with AI and retry UI behavior to the existing `/issues?new=1` inline composer in `IssuesPage.svelte`, beside its Create work item action. Prevent duplicate requests, preserve title/description/labels until one complete result arrives, show category-specific trimmed messages, clear loading in finally, support cancellation, and keep the action enabled after failure. Add browser-mode coverage for this exact route and leave Skills and other flows unchanged.",
      "acceptanceChecks": [
        "A failed enhancement leaves title, description and labels byte-for-byte unchanged and resets loading",
        "Double activation starts only one request and the owner can immediately try again after a failure",
        "Distinct visible messages cover invalid output, timeout, network, auth, rate/quota and unknown failures with no stray newlines",
        "A successful complete proposal is the only point at which fields are replaced"
      ],
      "dependsOn": [
        "enhance-route"
      ]
    }
  ]
}
```
