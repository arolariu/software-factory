---
status: proposed
date: 2026-12-04
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Generate skill proposals with an unpersisted tool-less Copilot session

## Context

Issue 55 asks the Skills page to turn a plain-language description into an editable `SKILL.md` proposal. The existing create flow already has the required persistence and conflict paths: `SkillEditor` submits files to `POST /api/settings/skills`, and the skill store parses the submitted files through `parseSkill` before it writes a version. Manual and uploaded skills therefore share one authoritative format boundary.

The factory already starts the pinned Copilot SDK in a fresh temporary directory with the owner's Copilot grant and a minimal environment. The proposed factory-managed drafting design also establishes that tool-less local sessions can produce a bounded proposal, and that prompts and agent output are untrusted. There is no existing skill-generation endpoint, generation table, or durable skill draft concept.

The feature must not accidentally turn generation into persistence. It also has to preserve typed editor content on success and failure, support cancellation, and avoid making model/provider text observable through logs or events.

This decision is limited to generating a new skill from the create form. It does not decide how existing skills, issue drafts, or other customizations use AI.

## Decision

1. **Generation is a command, not a draft or write.** Add one owner-only, Origin- and CSRF-protected POST endpoint in the capability route family. It accepts a bounded non-empty description and returns one validated `SKILL.md` string. It cannot call a skill-store mutation and does not create a table row, version, audit record, generation job, or event.
2. **The server owns the model boundary.** The browser sends only the owner's description. The server resolves the requester's current valid default Copilot grant, creates a fresh tool-less local SDK session in a temporary directory, sends one turn, and cleans it up. The browser never receives a token or SDK capability, and a request cannot name a repository, path, tool, session, or external write target.
3. **Prompt construction is isolated.** One pure, unit-tested function builds the prompt. It states the repository's Agent Skills contract, requires name/description frontmatter and Markdown instructions, and requires the model to return only the document. The description appears inside a random fence labelled as untrusted owner data and cannot close that fence as prompt syntax.
4. **Model text is untrusted.** The generator removes only a single optional pair of surrounding Markdown code fences. It creates an in-memory file named `SKILL.md` and validates it with the existing `parseSkill`; duplicate frontmatter/name/description/path/size rules are not implemented. Invalid, empty, or non-text output becomes a safe problem with existing field messages. Raw output, prompts, provider messages, and transcripts are not logged or persisted.
5. **Cancellation and deadlines are part of the operation.** The HTTP route, generation service, and SDK invocation share an abort signal and a bounded timeout. The portal owns a per-request `AbortController`; repeated submission is disabled; Cancel and component teardown abort the request. Runtime teardown and temporary-directory removal run on success, timeout, provider failure, and cancellation.
6. **The editor applies a proposal atomically.** A successful response replaces only the create editor's current `SKILL.md` after saving the complete pre-generation draft in memory. Other files and note remain visible and become part of the Undo snapshot. Failed and cancelled requests do not mutate the editor. Regeneration replaces the current draft only after success and updates the snapshot to immediately before that replacement.
7. **Undo is the overwrite confirmation.** The create flow need not show a separate warning before replacement because Undo restores the exact pre-generation full draft. Undo remains available until it is used or a later successful generation establishes a new snapshot. It never calls the server.
8. **Save stays the sole persistence point.** A generated or edited proposal uses the existing Save handler, create request, validation, name conflict handling, and version semantics. Generation availability does not alter manual creation, upload, preview, cancellation, or the existing skill format.
9. **No customizations enter generation.** The session receives no skills, plugins, MCP servers, repository instructions, file tools, shell, or repository context. This use case uses the narrow tool-less factory-managed session capability rather than a run or the BYOC runtime.
10. **Failures preserve the flow.** Reauthorization, unavailable/disabled model access, quota/rate limits, timeouts, empty responses, malformed Markdown, and validation failures are mapped to existing user-facing problem patterns. The description and editor state remain in memory so the owner can retry or continue manually.

## Alternatives considered

### Generate in the browser with a Copilot API

Rejected. It would expose an owner token to browser code or require a separate token exchange and SDK surface. It would duplicate the existing server-side runtime lifecycle and weaken the rule that tokens stay out of portal DTOs.

### Persist a generation or skill draft

Rejected. A proposal is short-lived editor state and issue 55 explicitly makes Save the persistence boundary. A generation table would add retention, ownership, recovery, and event-log decisions without helping the create flow.

### Invoke a GitHub cloud agent or repository-scoped session

Rejected. The feature does not need a repository, cannot permit external writes, and must work independently of a connected target repository. A tool-less local session provides the narrowest existing capability.

### Accept model output without server validation

Rejected. Agent output is untrusted, and browser-only checks can be bypassed. The server must enforce the same parser that protects persisted skills before it returns a proposal.

### Implement a second prompt-specific Markdown/YAML validator

Rejected. A duplicate validator would drift from manual creation and could accept text that Save later refuses. `parseSkill` remains authoritative.

### Require a confirm dialog whenever the editor already has content

Not selected. Exact Undo restoration satisfies the no-data-loss requirement without adding a second modal to every regeneration. The user may still cancel generation before it completes and can restore the full prior draft after a successful replacement.

### Stream generated Markdown directly into the editor

Rejected for the first version. Streaming would expose partially invalid text, complicate atomic Undo, and make cancellation appear to have changed the draft. One bounded, validated proposal is simpler and meets the issue.

## Consequences

### Positive

- Manual authoring becomes easier without changing the saved skill format or its validation rules.
- No model result reaches the skill store until the owner explicitly clicks Save.
- A provider failure, timeout, cancellation, or invalid result leaves the user's description and draft intact.
- The browser has a small, testable API, while token custody and validation stay in the server.
- The model has no tools or repository access, matching the minimum reach needed for this task.

### Costs and follow-ups

- Generation consumes Copilot quota and needs a valid default Copilot account; manual creation remains available when it is not.
- A synchronous request uses a server runtime for the bounded turn and therefore needs a request deadline and UI cancellation.
- The capability route wiring must reach identity token methods without making the skill store responsible for model access.
- Tests must fake SDK sessions rather than make network calls, including cleanup and cancellation races.
- The existing skill authoring documentation must state that AI-generated content is only an editable proposal and that Save performs persistence.

### Risks

- A model can still produce misleading or harmful instructions inside a valid skill. The owner must review the proposal before Save, the generation session has no tools, and consumers remain bounded by later loadouts and runtime permissions.
- A model call can be slow or lose connectivity. Deadlines, Cancel, preserved editor state, and manual authoring bound that failure.
- A future validation change could alter generation behavior. Calling `parseSkill` directly and testing both manual and generated flows keeps one source of truth.
- A client disconnect may race model completion. The abort signal is checked before applying or returning any proposal, and the route is never given a persistence capability.

## References

- Issue 55: *Add "Generate with AI" option to the create skill flow in the Skills page*
- [Skill and MCP server stores design](../../superpowers/specs/2026-11-28-skill-and-mcp-server-stores-design.md)
- [Factory-managed runtime and drafting design](../../superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md)
- [ADR 0010: exactly three runtimes](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)
- [ADR 0011: one owner and owner-initiated capabilities](../../adr/0011-one-owner-per-factory-and-every-capability-on.md)
- [ADR 0023: untrusted agent text](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
