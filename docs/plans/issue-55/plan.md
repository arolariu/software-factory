# Issue 55: generate a skill with AI

## Problem

The Skills page can create a skill only by entering its `SKILL.md` by hand or by uploading files. Starting a useful skill still requires the instance owner to know the Agent Skills frontmatter and format before they can begin editing.

The create flow needs an optional Copilot-assisted starting point. Copilot may propose a complete `SKILL.md`, but that text is untrusted output: it must be returned to the editor only after the server validates it with the same parser used by skill saves. Generation must not write a skill, a version, or any other durable record. Manual creation and the existing Save action remain the persistence boundary.

## Goals

- Add a clearly labelled **Generate with AI** path next to the manual create path.
- Accept a non-empty, bounded plain-language description and send it to a tool-less Copilot local session.
- Construct the generation prompt in one testable function, fence the owner's description as data, request only valid `SKILL.md`, and remove only surrounding Markdown code fences from the response.
- Validate generated content with the authoritative `parseSkill` rules before returning it to the browser.
- Preserve the current editor draft until a validated response arrives; then let the owner edit, regenerate, undo the last replacement, or cancel an in-flight request.
- Keep the description and editor content on model, authentication, quota, timeout, cancellation, empty-response, or malformed-output failures.
- Announce loading and errors accessibly, block duplicate submissions, and leave the existing manual path unchanged.
- Prove success, invalid output, provider failure, cancellation, regeneration, undo, and no-save behavior with mocked model clients and component tests.

## Non-goals

- Generating or revising existing skills with AI.
- Multi-turn chat, bulk generation, automatic saving, or changing the skill storage format.
- Giving the generation session repository files, skills, plugins, MCP tools, or any runtime other than the existing factory-managed local Copilot runtime.
- Changing skill validation rules, adding feature flags, or adding a separate persisted generation/draft table.
- Adding AI generation to other settings pages or tabs.

## Approach

Add a CSRF-protected owner-only generation command under the capability API. Its request schema contains the description and its response contains only a validated `SKILL.md` string. The route resolves the owner's current default Copilot grant; it does not accept a token, repository, or platform write target from the portal.

The server generation service will use the pinned Copilot SDK and the same fresh-runtime lifecycle used by existing Copilot access and run-session code: a temporary directory, minimal environment, no available tools, a bounded single turn, and cleanup on every exit. The isolated prompt builder supplies the format contract and places the owner description inside a per-request random fence. The model response is treated as data. After removing one optional outer Markdown fence, the service creates one in-memory `SkillFile` at `SKILL.md` and calls `parseSkill`. A malformed or empty proposal becomes an actionable `INVALID_SKILL` problem; provider/authentication failures use the existing problem vocabulary and do not include raw model or provider text.

The browser calls this endpoint through the existing `sendStore` pattern and only replaces editor state after a successful response. `SkillEditor` captures the complete draft immediately before each successful replacement. Undo restores that snapshot, including earlier `SKILL.md` text, note, and other files. A request has a component-owned `AbortController`; cancellation and component teardown abort it, clear the loading state, and never touch the current draft. Save continues to call the existing create endpoint and therefore remains the only operation that persists a skill.

```mermaid
sequenceDiagram
    actor Owner
    participant Editor as Skills create editor
    participant API as Capability generation route
    participant Gen as Tool-less Copilot generator
    participant Validator as skill format parser
    participant Store as Skill store

    Owner->>Editor: Describe desired skill
    Editor->>API: POST generation request
    API->>Gen: Prompt in fresh local session
    Gen-->>API: Untrusted SKILL.md proposal
    API->>API: Strip optional outer code fence
    API->>Validator: parseSkill([SKILL.md])
    alt Valid proposal
        Validator-->>API: Parsed skill
        API-->>Editor: Validated proposal only
        Editor->>Editor: Snapshot draft and replace SKILL.md
        Owner->>Editor: Edit, regenerate, undo, or Save
    else Invalid or provider failure
        API-->>Editor: Friendly problem fields
        Editor-->>Owner: Error, description and draft retained
    end
    Owner->>Editor: Save
    Editor->>Store: Existing create-skill request
```

## Contracts and invariants

1. Generation is an owner action, but it is not an external or persisted write. The route still uses the existing owner check plus Origin and CSRF verification.
2. A generation request cannot create, update, archive, or seed a skill. It has no access to capability-store write methods.
3. The Copilot session receives no tools and no repository context. The owner's description is fenced and is never interpreted as a factory instruction.
4. Output must pass `parseSkill` in the server before it crosses the API boundary. Saving repeats the existing validation, so hand edits receive the same checks.
5. Provider messages, prompts, token values, generated files, and transcripts are not logged, returned in events, or stored.
6. A failed or cancelled request cannot clear the editor. A validated response is applied atomically, and Undo restores the exact pre-replacement draft.
7. Manual **New skill**, upload, preview, save, conflict handling, versioning, and cancellation remain available and use their existing paths.

## Risks and mitigations

- **Prompt injection or malformed output.** The description is fenced as untrusted data, the session has no tools, and the server accepts output only through `parseSkill`; it never executes or persists model text.
- **Request cancellation and runtime cleanup.** The generation operation owns an abort signal and timeout, races provider/session work against it, and retains the temporary-runtime cleanup path on failure and cancellation.
- **Token, entitlement, or model unavailability.** Existing API problem codes and owner-facing Copilot settings guidance distinguish reauthorization, temporary provider failure, quota/rate limits, and timeouts without exposing provider text.
- **Data loss in the editor.** No draft mutation occurs until validation succeeds. The prior full editor draft is kept for Undo, and cancellation/error paths are read-only.
- **Slow or concurrent model requests.** One request per browser editor, disabled repeat submissions, a server deadline, and lifecycle cancellation bound concurrency and duration. A fresh temporary session prevents a request from mutating reusable session state.
- **Validation drift.** The generator imports the existing skill parser instead of duplicating frontmatter or name/description rules. Tests feed parser failures through the route and UI.
- **Unsafe Markdown.** The generated text enters the plain-text editor. Any preview continues through the existing `safeMarkdown` sanitizer and strips frontmatter exactly as the manual flow does.

## Verification plan

- Unit-test the prompt builder, code-fence stripping, valid proposal extraction, validation failures, provider failures, timeout/cancellation, and runtime cleanup with mocked Copilot clients.
- Route-test request authentication/CSRF, description validation, default-account preconditions, validated responses, and the absence of any skill-store write.
- Component-test disabled empty descriptions, loading and duplicate-submit blocking, cancel, success, invalid output, failure, regeneration, exact Undo restoration, accessible status/error text, editing, and existing Save semantics.
- Run the targeted server and Svelte browser tests, then `npm run check` and the existing build. Run `npm run coverage` if the changed modules are not fully covered by targeted runs.
- Review the final diff and issue PR description to confirm `Closes #55`, draft state, no unrelated files, no token/prompt logging, and no persistence before Save.

```json
{
  "summary": "Add a synchronous, owner-only Copilot generation command for the create-skill flow. A fresh tool-less local session returns unpersisted SKILL.md text only after the existing parser validates it. The create editor then supports accessible loading/cancel/error states, regeneration, editing, and exact undo to the pre-generation draft, while manual creation and the existing explicit Save path remain unchanged.",
  "pieces": [
    {
      "id": "generation-service",
      "title": "Add the validated skill generation service and API",
      "scope": "Add shared request/response schemas, a testable prompt builder, optional-fence response cleanup, and an owner-scoped generation route backed by the existing pinned Copilot SDK runtime. Resolve the owner's default connected Copilot account, use a fresh tool-less temporary session, propagate cancellation and a server deadline, validate the proposal with parseSkill, and normalize provider errors. Add mocked unit and route tests. Do not persist prompts, responses, sessions, or skills, and do not add UI.",
      "acceptanceChecks": [
        "The route rejects empty or oversized descriptions and requires the existing owner, Origin, and CSRF checks",
        "The prompt builder fences the description and asks for one complete SKILL.md with required name and description frontmatter plus instructions",
        "Valid model output is fence-stripped, parsed by the authoritative skill parser, and returned without touching the skill store",
        "Empty, malformed, or parser-invalid model output returns actionable fields; auth, quota, timeout, and provider failures are friendly and redact raw details",
        "Cancellation and every failure force-stop or otherwise clean up the temporary runtime",
        "Mocked tests cover prompt construction, success, validation failure, provider failure, timeout, and cancellation"
      ],
      "dependsOn": []
    },
    {
      "id": "create-editor-ai",
      "title": "Add Generate with AI to the create-skill editor",
      "scope": "Expose Generate with AI alongside the existing manual New skill path, with a labelled bounded description field and submit disabled while empty or busy. Call the new endpoint with an AbortController; render accessible loading, error, and cancellation states; block duplicate submits; apply only a successful validated proposal; preserve the complete pre-generation draft for Undo; support regeneration and free editing. Keep uploads, preview, note, Cancel, Save, conflict handling, and the manual template flow unchanged. Add component tests for these states with mocked fetches.",
      "acceptanceChecks": [
        "Manual New skill creation still opens the existing editable template and Save behavior is unchanged",
        "Empty descriptions cannot be submitted, and in-flight generation has a status announcement and disabled duplicate submission",
        "Cancel aborts the request and retains the description and exact current draft",
        "A valid proposal populates the editable SKILL.md field and can be changed or saved through the existing create request",
        "Undo restores SKILL.md, note, and other files exactly as they were immediately before the latest successful replacement",
        "Validation, provider, auth, timeout, empty-response, and malformed-response failures show an accessible actionable message without data loss",
        "Component tests mock all model requests and cover success, cancel, failure, validation failure, regeneration, Undo, keyboard labels, and the explicit no-save boundary"
      ],
      "dependsOn": [
        "generation-service"
      ]
    },
    {
      "id": "integration-regression",
      "title": "Complete cross-layer regression coverage and skill authoring docs",
      "scope": "Connect any final shared API wiring exposed by the two implementation pieces, add cross-layer tests for the create page and capability route, and update the existing skill-store design text to describe manual or AI-assisted authoring and the no-persistence-before-Save boundary. Confirm existing upload, conflict, version, preview, accessibility, and save paths remain intact, then run the repository checks and coverage. Do not alter storage, other tabs, existing skills, or unrelated architecture.",
      "acceptanceChecks": [
        "A mocked end-to-end browser flow generates, edits, and explicitly saves a skill while observing that generation itself makes no create-skill request",
        "Existing create, upload, conflict, list, detail, preview, and save component tests still pass",
        "Server and browser tests cover the new branches and preserve the repository's 95 percent coverage thresholds",
        "npm run check and npm run build pass with no TypeScript or Svelte diagnostics",
        "The related skill authoring documentation states that AI output is a validated editable proposal and is persisted only by Save",
        "The final diff is limited to the generation contract/service, route, editor/client, tests, and directly related documentation"
      ],
      "dependsOn": [
        "create-editor-ai"
      ]
    }
  ]
}
```
