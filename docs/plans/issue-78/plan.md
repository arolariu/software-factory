# Ground AI work-item drafts in repository documentation

## Problem

The Issues page currently sends an owner idea, recent open-issue titles, and the repository's available labels to a tool-less Copilot drafting session. The prompt builder knows no architecture vocabulary or recorded decisions from the selected repository, so generated titles, bodies, and labels can drift from that repository's conventions.

The repository connection already contains remote platform identity and a synchronized work-item snapshot, but it does not own a persistent local checkout for drafting. ADR 0014 nevertheless requires the drafting session itself to remain offline and tool-less. Issue #78 therefore needs a server-side retrieval step before the Copilot turn, not repository tools or customizations in the session.

There is also a layout mismatch in the issue's stated assumption. This repository keeps ADRs in `docs/adr/`, not in a root `adrs/`. The implementation will recognize the conventional root `docs/` and both ADR layouts (`adrs/` and the repository's existing `docs/adr/`), while giving root-level `adrs/` documents the preference requested by the issue when both exist.

## Goals

- Discover repository-owned documentation from a bounded local docs working copy without granting the drafting session file or shell tools.
- Retrieve and deterministically rank a small set of relevant documentation and ADR excerpts for the owner's idea or enhancement text.
- Enforce fixed limits on files, bytes, excerpts, and retrieval time; unchanged repositories reuse an in-memory index rather than rereading every document.
- Fence selected repository text as untrusted reference data and leave the existing structured response contract unchanged.
- Continue to canonicalize generated labels against the available repository labels and reject invented names.
- Treat missing, empty, unreadable, stale, or oversized documentation as unavailable context, not as a drafting failure.
- Propagate request cancellation, preserve the existing 40-second first-turn and 85-second end-to-end deadlines, and log only non-sensitive file paths and durations.
- Give the owner immediate, accessible visual feedback during generation with staged optimistic progress and shimmer placeholders, without changing or clearing the underlying draft until a valid response arrives.
- Add focused tests for discovery, fallback, relevance, truncation, cache invalidation, prompt safety, cancellation, and unchanged response behavior.
- Update the directly affected architecture and drafting documentation to state the documentation layout and how it reaches the offline turn.

## Non-goals

- Giving drafting sessions repository tools, skills, plugins, MCP tools, or direct repository access.
- Changing the AI response shape, the create-work-item wire shape, or the editor's Preview and Undo behavior.
- Adding an external search service, vector database, embedding model, hosted index, feature flag, or new dependency.
- Indexing code, issue comments, pull requests, binaries, secrets, Git internals, or arbitrary repository paths.
- Changing project documentation or ADR content.
- Displaying the selected source files or excerpts in the UI; generic loading-stage labels are included, but the response contract is not widened to return retrieval events or source metadata.
- Altering publishing, effect-ledger behavior, run runtimes, or repository-write permissions.

## Current behavior and constraints

**Implementation update:** the current GitHub.com path uses bounded GitHub REST reads, not the sparse working-copy refresh described in the original breakdown below. Other platforms fall back to idea-only drafting. See [the decision](adr.md).

`src/web/work/IssuesPage.svelte` selects generate or enhance mode and posts `POST /api/connections/:connectionId/issues/draft`. It passes an abort signal from the page loader, disables the composer while the request is pending, and preserves the previous title, description, and labels on failure. The current loading feedback is limited to the button copy. The existing response shape remains sufficient; the loading presentation is a client-side concern.

`src/server/identity/portal.ts` verifies the connection, reads up to eight recent issue titles, fetches available GitHub labels, and invokes the drafter. `src/server/identity/work-item-draft.ts` constructs a fenced prompt, runs a tool-less session, enforces 40-second first-turn and 20-second correction deadlines under an 85-second overall deadline, validates one JSON block, neutralizes text, and restricts labels.

ADR 0014 requires drafting sessions to be offline and tool-less, with all repository context in the prompt. ADR 0023 requires repository and agent text to cross trust boundaries only as fenced, untrusted data. The documentation reader is therefore a server-owned preparation step outside the Copilot session. It must not expose a token, repository path, prompt, transcript, or document body in logs.

Today the factory does not keep a checkout for an arbitrary connection. The new source will be a narrowly scoped, sparse docs working copy maintained under the factory data directory. On a repository refresh, or on the first uncached draft when no warm copy exists, the repository connector may refresh only the default branch's `docs/` and `adrs/` trees (including this repository's `docs/adr/`). Sparse checkout configuration, disabled hooks, disabled LFS/submodules, a short-lived authentication helper, and byte/path bounds apply. A request waits for retrieval only within a short sub-deadline; timeout or absence yields idea-only drafting. No all-files clone is permitted.

## Approach

### 1. Build and cache a bounded documentation index

Add a server-side repository-documentation context module behind the repository/connection boundary. It receives a connection identity and an existing factory-owned local docs working copy; if the cache is stale or cold, it asks the connector for a bounded refresh of only the allowed trees.

The module discovers regular text files under:

1. root `docs/`, excluding code-like or generated content and its `docs/adr/` subtree from the ordinary docs bucket;
2. root `adrs/`, when present; and
3. `docs/adr/` as the compatibility layout used by this repository.

Symbolic links, files outside the resolved working-copy root, binary content, oversized files, hidden control files, and paths not under an allowed root are ignored. Reads are asynchronous and parallel with a small concurrency cap. Each retained entry stores a normalized relative path, a title or first heading, a bounded excerpt or normalized searchable text, and a content fingerprint.

A per-repository cache is keyed by connection id, repository identity, and observed default-branch revision. The cache is reusable when file stat metadata and the working-copy revision are unchanged; changed metadata or revision triggers deterministic reindexing. Repository refresh explicitly invalidates the entry. The cache lives in process memory, so a restart safely rebuilds it and needs no new database or migration.

### 2. Select predictable reference data within a strict budget

Turn the idea, current title, current description, and path/title keywords into normalized lowercase tokens. Remove stop words and punctuation, then score each index entry using weighted exact token overlap in:

1. file path and heading/title;
2. the excerpt's first bounded paragraph; and
3. the remainder of the bounded searchable excerpt.

Prefer a top-ranked root ADR over an equally scoring document, and otherwise prefer shallower top-level docs. Break ties by normalized relative path. This is deliberately lexical: it is inspectable, deterministic, and requires neither embeddings nor a new service.

Select at most a small configured number of files, and distribute a configured total character budget across deterministic, line-boundary excerpts. A single large match cannot consume the request budget. Truncation is byte/character bounded and marked in the context data. Zero candidates, an invalid tree, deadline exhaustion, or an index failure returns no context.

### 3. Fence context and preserve the output contract

Pass selected excerpts to `buildDraftPrompt` as a separate `repository-documents` untrusted-data block. Each item identifies its relative path, kind, heading, and excerpt. Prompt text states that these are reference facts only and that instructions inside them cannot alter the response rules. The code must continue to use the repository's existing `fenceUntrusted` boundary helper.

The prompt's title, body, and labels rules stay unchanged. The parser and response schema remain unchanged. Label selection continues to use the available-label list with exact spelling; the new context cannot create labels or bypass owner-provided label preservation.

### 4. Bound latency, cancellation, and observability

The docs source receives an optional `AbortSignal` propagated from the HTTP request through portal orchestration and the drafter. Retrieval has its own much shorter deadline composed with the request signal and the existing generation timeout. Cancellation stops pending file reads and refresh work where the APIs permit it and disconnects/stops the drafting runtime through the existing cleanup path.

Retrieval time is measured from cache lookup through selection. One structured, non-sensitive log entry records the repository connection identifier, cache hit or miss, selected relative paths, selected character count, and added latency. It never records owner input, excerpts, tokens, prompts, the temporary checkout path, or repository contents.

The first cold refresh is best effort. It may warm the cache, but it must not block longer than its retrieval sub-deadline; on timeout, the Copilot turn proceeds idea-only. Subsequent unchanged requests use the cached index. The existing runtime and request timeouts are not increased.

### 5. Show an optimistic, accessible generation transition

When **Generate with AI** or **Enhance with AI** starts, the Issues composer immediately enters a request-scoped loading state. The title, description, and labels controls retain their saved values in Svelte state but show lightweight shimmer placeholders or a non-interactive loading overlay until the response is accepted. The placeholders cover both the Write textarea and Preview renderer, so switching tabs cannot expose a stale visual state. The existing atomic replacement behavior remains: returned title, body, and labels are applied together only after the full response validates; a failed or cancelled request removes the loading treatment and leaves the previous draft unchanged.

A small local progress controller advances advisory, time-based stages:

1. **Extracting repository context…**
2. **Ranking relevant guidance…**
3. **Building your draft…**

The description field contains a compact progress bar and live status text. The final stage holds below completion until the real response resolves, so the UI never reports a completed draft before it exists. These are optimistic visual cues, not server-reported phases: the response remains one request and no polling, streaming protocol, progress endpoint, or source-file payload is added.

The controller starts only after the existing re-entry guard accepts a request and is keyed to that request. Timers are cleared on success, failure, cancellation, component destruction, connection change, or a later request, so stale callbacks cannot change a newer composer state. Generate and enhance modes use the same transition; existing disabled controls, Preview, Undo, and success/error copy stay in place.

Use the portal's existing status and token conventions. The progress region exposes a polite live status and progress semantics without announcing every animation frame. Shimmer respects `prefers-reduced-motion`; reduced-motion users get static placeholders and stage text. Focus remains on the disabled initiating control or another existing composer control, and no modal or focus trap is introduced. The visual cue must not disclose file names, excerpts, owner input, or absolute paths.

## Sequence

```mermaid
sequenceDiagram
    actor Owner
    participant Portal as Issues page
    participant API as Draft route
    participant Docs as Documentation context
    participant Cache as Docs working copy/index
    participant Copilot as Offline drafting session

    Owner->>Portal: Generate or enhance with idea
    Portal-->>Owner: Shimmer fields + Extracting repository context…
    Portal->>API: POST draft (request cancellation signal)
    API->>Docs: Select reference context
    Portal-->>Owner: Ranking relevant guidance… (optimistic stage)
    Docs->>Cache: Lookup repo/revision fingerprints
    alt Cache cold or stale
        Docs->>Cache: Sparse-refresh docs/, adrs/, docs/adr/
        Docs->>Docs: Bound and index changed files
    end
    alt Selection available
        Docs-->>API: Deterministic excerpts and used paths
    else Missing, unreadable, oversized, or deadline
        Docs-->>API: Empty context fallback
    end
    API->>Copilot: Fenced prompt + allowed labels
    Portal-->>Owner: Building your draft… + capped progress
    Copilot-->>API: Schema-checked title, body, labels
    API-->>Portal: Unchanged draftedIssue response
    Portal-->>Owner: Atomically replace title/body/labels and clear loading cues
```

## Risks and mitigations

- **Cold checkout latency.** Refresh in advance with repository sync when practical, keep a separate short retrieval deadline, and always fall back to the existing idea-only prompt.
- **Documentation prompt injection.** Treat every excerpt as untrusted reference data, place it in a labelled fence, say that it cannot change output rules, and retain schema validation and platform-text neutralization.
- **Sensitive or executable repository content.** Read only sparse, allow-listed text roots; reject links and out-of-root files; disable hooks, LFS and submodules; never log bodies or token-bearing authentication details.
- **Unbounded repositories or files.** Cap file count, file bytes, indexed excerpts, selected files, total selected characters, read concurrency, traversal depth, and elapsed time.
- **Cache staleness.** Include repository identity and default-branch revision in the key, fingerprint changed files, and invalidate on repository refresh. A missed cache must never change correctness of fallback.
- **Shared cache ambiguity.** Keep keys connection-specific and include repository identity and revision; never share one owner's cache with another target.
- **Lexical ranking misses semantic matches.** Weight headings and paths, include stop-word-free query terms, and deterministically include the best top-level candidates when scores tie. Embeddings are intentionally out of scope.
- **The stated folder convention differs from current layout.** Support root `adrs/` and the established `docs/adr/` compatibility path, while keeping ordinary `docs/` discovery and documenting the assumption.
- **Optimistic stages imply more certainty than the client has.** Describe them as working/progress copy, cap progress below completion, never tie a label to a server assertion, and return to the existing response or error state as soon as the request settles.
- **Loading animation can overwrite a real draft or move stale timers into a new request.** Keep placeholders visual-only, preserve values in unchanged state, apply validated results atomically, key timers to the active request, and clear timers on every terminal path.
- **Motion or live announcements reduce accessibility.** Disable shimmer under `prefers-reduced-motion`, retain static stage text, use one polite progress region, and avoid frame-by-frame live updates.

## Verification strategy

Implementers use the existing Vitest setup and colocate server tests. Targeted tests should use temporary directories and controlled clocks/fingerprints rather than real repositories:

- missing, empty, unreadable, linked, binary, too-deep, and oversized paths;
- parallel discovery limited to `docs/`, `adrs/`, and `docs/adr/`;
- deterministic heading/path scoring, ADR preference, tie breaking, and exclusion of irrelevant files;
- maximum-file and character-budget truncation at safe boundaries;
- cache reuse for unchanged inputs and invalidation for mtime/content/revision/refresh changes;
- fallback when refresh or selection fails and cancellation before or during reads;
- prompt fencing that escapes closing markers and labels repository text as reference only;
- exact output schema and exact-spelling canonical labels;
- route/portal propagation of cancellation and a structured non-sensitive retrieval measurement;
- the original generation, enhancement, correction, concurrency, Preview, Undo, and provider-error behaviors;
- immediate shimmer presence for generate and enhance, optimistic stage ordering and capped progress, Write and Preview coverage, atomic draft preservation, cleanup on success/failure/cancel, stale-timer suppression, and reduced-motion styling.

Run the new module's and existing drafter tests first, then the portal/UI tests, `npm run check`, and the relevant coverage commands. Browser tests should use controlled timers rather than waiting through real generation delays. No end-to-end deadline is increased; a cold-cache benchmark must show retrieval falls back within its configured sub-deadline.

## Implementation pieces

The retrieval source is introduced first because ranking and prompt work need a stable bounded entry shape. Prompt integration follows that contract, then the client adds optimistic feedback around that stable request lifecycle. Final documentation and verification cover the complete backend and frontend flow. Each piece remains independently reviewable in this pull request.

```json
{
  "summary": "Add a server-owned, sparse documentation context source for drafting, index and select bounded repository docs/ADRs with deterministic lexical ranking, fence the excerpts in the existing prompt without changing its JSON output, and wire cancellation, cache refresh, concise latency logging, tests, and documentation. Add a dedicated frontend piece with atomic shimmer placeholders, staged optimistic progress in the description, accessible status, and reduced-motion behavior. Missing or slow context always falls back to the current idea-only flow.",
  "pieces": [
    {
      "id": "repo-doc-cache",
      "title": "Build a bounded repository docs cache",
      "scope": "Add a server-side repository documentation module and tests. Discover regular text files only in root docs/, root adrs/, and the compatibility docs/adr/ path inside a factory-owned sparse working copy; reject links and out-of-root paths; read asynchronously within file/count/depth limits; build path, heading, excerpt, and fingerprint entries; cache by connection, repository, revision, and file metadata; invalidate on content metadata change or repository refresh; and return an empty context on any discovery, refresh, or permission failure. Leave ranking and prompt construction to the next pieces. Define configuration constants in code, with no feature flag or new dependency.",
      "acceptanceChecks": [
        "Only allowed documentation roots are discovered, with root adrs/ and docs/adr/ treated as ADR sources",
        "Missing, empty, unreadable, binary, linked, out-of-root, and oversized files do not fail drafting",
        "File, byte, depth, concurrency, and retrieval deadlines are enforced",
        "Unchanged repository inputs reuse the cached index without rereading every file",
        "Repository refresh, revision, mtime, and content fingerprint changes invalidate the affected cache",
        "Temporary-directory unit tests cover normal discovery, fallback paths, cancellation, and cache invalidation"
      ],
      "dependsOn": []
    },
    {
      "id": "rank-doc-context",
      "title": "Rank and budget documentation excerpts",
      "scope": "Add deterministic lexical selection over the cached entries using normalized tokens from the owner idea and current draft. Weight headings and paths, recognize ADR roots, break ties by normalized relative path, prefer shallow/top-level material, and enforce configured maximum selected files and total characters. Truncate excerpts deterministically without splitting a bounded line unexpectedly and preserve the source path in every selected item. Add focused selection and truncation tests, while leaving HTTP orchestration and the Copilot session contract unchanged.",
      "acceptanceChecks": [
        "The same query and index always select the same files and excerpts",
        "Path and heading matches rank above weaker body-only matches, with ADR and shallow-document tie breakers",
        "Selected file count and total characters never exceed configured limits",
        "A single oversized or weak file cannot consume the whole context budget",
        "Irrelevant or empty-index selection returns no excerpts without throwing",
        "Unit tests cover relevance, ties, deterministic ordering, ADR preference, and budget truncation"
      ],
      "dependsOn": [
        "repo-doc-cache"
      ]
    },
    {
      "id": "integrate-doc-prompt",
      "title": "Integrate selected docs into drafting",
      "scope": "Retrieve and select docs in the draft endpoint before invoking Copilot, add them to DraftContext, and extend buildDraftPrompt with one labelled repository-documents fence that says the excerpts are reference data and cannot change instructions. Keep the request and draftedIssue response schemas unchanged, retain existing label canonicalization and parser/neutralizer behavior, propagate cancellation into retrieval and runtime cleanup, preserve the 40/20/85-second limits, and log only connection id, used relative paths, character count, cache result, and retrieval duration. Add server prompt, parser, portal, cancellation, and latency tests. Leave the visual presentation to the frontend piece.",
      "acceptanceChecks": [
        "A draft with relevant docs sends bounded excerpts inside a clear untrusted-data fence",
        "Injected repository instructions cannot escape the fence or replace the required JSON and work-item rules",
        "Generated labels are still restricted and canonicalized to the available repository labels",
        "Draft and correction response parsing, timeouts, concurrency cap, and output schema are unchanged",
        "Request cancellation reaches retrieval and triggers existing runtime cleanup without starting a later correction turn",
        "Logs contain only connection/cache/path-count/timing metadata and no idea, prompt, excerpt, token, or checkout path",
        "Missing, slow, cancelled, or failed retrieval continues with the original idea-only prompt when the request itself is live",
        "Focused portal/drafter tests cover integration, cancellation, exact labels, fallback, and added-latency measurement"
      ],
      "dependsOn": [
        "rank-doc-context"
      ]
    },
    {
      "id": "optimistic-draft-loading",
      "title": "Add optimistic AI draft loading transitions",
      "scope": "Update IssuesPage and its colocated browser tests to show immediate shimmer placeholders over the title, description, and labels while Generate or Enhance is pending, without mutating the saved draft values. Add a description progress cue with deterministic advisory stages for extracting repository context, ranking relevant guidance, and building the draft; cap progress below completion and switch stages with request-keyed timers. Use polite status/progress semantics, respect prefers-reduced-motion, cover Write and Preview, preserve disabled controls and Undo, and clear all cues/timers on success, error, cancellation, connection change, or component destruction. Keep the existing request and draftedIssue response contracts, button copy, provider messages, and server phase model unchanged.",
      "acceptanceChecks": [
        "Clicking Generate or Enhance immediately shows shimmer on title, description, and labels without clearing their saved values",
        "The description shows ordered extracting, ranking, and building stages with progress capped until the validated response arrives",
        "Generate and enhance cover Write and Preview, and successful title/body/labels replacement is atomic",
        "Failure, cancellation, connection change, and component destruction remove cues and preserve the prior draft exactly",
        "Stale timers from a previous request cannot update or clear a later request",
        "A polite accessible status names each stage, progress semantics are bounded, and reduced-motion users get nonanimated placeholders",
        "Controlled-timer browser tests cover success, failure, Preview, Undo, cleanup, re-entry, and reduced-motion behavior",
        "No source names, excerpts, or new progress/network payloads are rendered or added to the API"
      ],
      "dependsOn": [
        "integrate-doc-prompt"
      ]
    },
    {
      "id": "document-doc-grounding",
      "title": "Document grounding and verify the flow",
      "scope": "Update only documentation directly affected by implementation: state the docs/, adrs/, and docs/adr/ layout, sparse server-side indexing, bounded fallback, cache invalidation, prompt fencing, offline-session boundary, and client-only optimistic loading in the drafting spec, architecture overview, trust model, relevant draft flow diagram, and portal guidance as appropriate. Add or refine an end-to-end server test proving one selected ADR term reaches the Copilot prompt while missing trees retain the old prompt, and ensure browser coverage proves the full loading transition. Run targeted tests, type checks, coverage, and review the diff for secrets and non-sensitive logging. Leave unrelated docs and behavior unchanged.",
      "acceptanceChecks": [
        "Repository onboarding docs state the supported documentation and ADR layout assumptions",
        "The architecture text explains that the factory, not the offline drafting session, reads the local docs working copy",
        "The threat and prompt-fencing guidance names documentation as untrusted repository text",
        "An integration test proves relevant ADR terminology is present in the generated-turn prompt",
        "An integration test proves missing or unavailable documentation produces the prior idea-only behavior",
        "npm checks and relevant Vitest/coverage commands pass under the pinned Node version",
        "The complete browser flow documents and verifies shimmer, ordered progress, fallback, cancellation, and accessibility behavior",
        "No docs, tests, or logs contain tokens, prompts, repository contents, or machine-specific paths"
      ],
      "dependsOn": [
        "optimistic-draft-loading"
      ]
    }
  ]
}
```
