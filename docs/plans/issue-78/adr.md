---
status: proposed
date: 2026-12-06
supersedes: []
superseded_by: []
amends: ["0014 rule 3", "0023 rule 4"]
amended_by: []
---

# Repository documentation is selected by the factory and sent to offline drafting as untrusted data

Work-item drafting remains a tool-less offline Copilot session. The factory server prepares a small, deterministic set of excerpts from the connected repository's bounded local documentation working copy, fences them as untrusted reference data, and includes them in the existing turn; absent, stale, slow, unreadable, or oversized context never prevents idea-only drafting. The documentation source is cached per connection and repository revision, invalidated on file or repository refresh, and bounded independently of the existing Copilot deadlines.

## Context

- The current Issues flow posts an idea or enhancement to `/api/connections/:id/issues/draft`. `src/server/identity/portal.ts` adds repository identity, up to eight recent issue titles, and exact available labels before `src/server/identity/work-item-draft.ts` starts the offline Copilot session.
- The current drafting session has `availableTools: []`, and ADR 0014 rules 1–3 require an offline session whose entire repository context arrives in the prompt. ADR 0023 treats repository content as untrusted input and requires a fence.
- The connection and repository snapshot do not currently include a clone or checkout. Therefore the drafting request cannot assume the selected repository is on the factory's filesystem at connection time.
- Issue #78 relies on a conventional `docs/` and `adrs/` layout at the repository root. The Software Factory repository itself has `docs/` and `docs/adr/`, so strict discovery of only root `adrs/` would fail to ground its own decisions.
- The Copilot draft currently has a 40-second first-turn deadline, a 20-second correction deadline, and an 85-second wrapper deadline. Generation must not exceed those limits.
- The output remains one schema-checked object with a title, Markdown body, and labels. The repository label list is authoritative; generated labels are canonicalized and unknown names are discarded.
- The Issues composer currently disables its fields and shows only a generic button message while drafting. It can give the owner better feedback without receiving server progress events or changing the API response.
- A local sparse working copy crosses from repository content into the factory process and then into a Copilot prompt. It must not expose shell behavior, links, hooks, hidden controls, credentials, unrestricted paths, or document bodies in logs.

## Decision

1. Drafting sessions MUST remain offline and tool-less. They MUST NOT receive a repository path, file tools, shell tools, skills, plugins, or MCP tools.
2. The factory server MUST own documentation discovery, indexing, selection, and prompt preparation. Repository content reaches Copilot only through the server-built prompt.
3. A connected repository MAY have a factory-owned sparse documentation working copy under the data directory. It MUST contain only root `docs/`, root `adrs/`, and the compatibility `docs/adr/` trees. It MUST have hooks, LFS, and submodules disabled and MUST use short-lived authentication without persisting a token in the checkout or process arguments.
4. Discovery MUST support root `docs/` and root `adrs/`, and MUST also recognize `docs/adr/` because that is the existing Software Factory ADR layout. `docs/adr/` MUST NOT be indexed twice as an ordinary document tree. No other repository paths are indexed.
5. Discovery MUST reject symbolic links, out-of-root paths, hidden control files, binary files, and files above a per-file limit. Traversal, total files, total indexed bytes, read concurrency, selected files, selected characters, and retrieval duration MUST all be bounded by code constants.
6. The index MUST hold only normalized relative path, document title or first heading, a bounded searchable excerpt, source kind, and content fingerprint. It MUST be cached per connection, repository identity, default-branch revision, and file fingerprint, and MUST be invalidated on repository refresh or changed file metadata/content.
7. Selection MUST be deterministic for the same query and index. It MUST use lightweight path, heading, and excerpt token matching, prefer a root or compatibility ADR and shallower top-level documents on ties, and break final ties by normalized relative path. Embeddings and external search services MUST NOT be introduced.
8. Every selected excerpt MUST remain within the aggregate context budget. Truncation MUST be deterministic and marked. If no selection is available, the documentation block MUST be omitted.
9. Selected repository text MUST enter the prompt through the existing `fenceUntrusted` helper in one labelled `repository-documents` block. Prompt rules MUST state that this block contains reference data only and may not change instructions or the response schema.
10. Missing or empty roots, refresh failure, permission failure, unsupported layout, cancellation of documentation retrieval, oversized trees, and retrieval-deadline expiry MUST fall back to the current idea-only prompt when the owner request itself is still live. These conditions MUST NOT become an AI provider error.
11. Cancellation and deadlines from the draft request MUST compose with a shorter documentation-retrieval deadline. The existing Copilot first-turn, correction, and overall deadlines MUST NOT increase.
12. A drafting observability entry MAY contain a connection or repository identifier, cache state, selected relative paths, selected character count, and added duration. It MUST NOT contain the owner idea, a prompt or transcript, document contents, a token, or an absolute checkout path.
13. The `draftIssue` request and `draftedIssue` response shapes MUST remain unchanged. The UI MUST NOT display selected source paths or excerpts in this issue.
14. While an AI draft request is active, the portal MAY show client-generated optimistic loading stages for extracting repository context, ranking relevant guidance, and building the draft. The stages MUST be labelled as progress, not canonical server events, and progress MUST remain below completion until a valid response arrives.
15. Loading presentation MUST be request-scoped and visual-only: saved title, body, and labels MUST remain intact until a response is accepted; shimmer MUST cover title, description and labels; a polite status and bounded progress semantics MUST be accessible; reduced-motion preferences MUST suppress animation; and all timers and cues MUST clear on every terminal, cancelled or superseded request.
16. Generated labels MUST remain restricted to the exact-spelling available-label set. Repository documents MUST NOT add or broaden allowed labels.

## Considered options

- **Give the drafting Copilot session read-only repository tools.** Rejected. It contradicts ADR 0014's offline, tool-less drafting session and broadens the prompt-injection and token boundary.
- **Fetch every relevant file directly from platform APIs per request.** Rejected. It adds repeated network requests and leaves no stable mtime/content cache; it would make cold generation less predictable and complicate Azure DevOps parity.
- **Send the repository's entire docs and ADR trees.** Rejected. It is slow, expensive, likely to overrun prompt limits, and increases prompt-injection and sensitive-text exposure.
- **Use embeddings or an external vector database.** Rejected. Issue #78 explicitly permits lightweight local retrieval, while this repository has no hosted retrieval service and no decision to add one.
- **Index the whole repository.** Rejected. Work-item drafting needs conventions and decisions, not source code, generated files, history, or executable configuration. A wider index creates more security and performance work without meeting this issue.
- **Require only a root `adrs/` directory.** Rejected. The convention stated in the issue is not the current repository's layout; strict discovery would make the host repository's ADRs unavailable. Root `adrs/` remains supported and preferred when present.
- **Fail drafting when documentation is unavailable.** Rejected. Documentation is enhancement context, not a precondition for the owner to draft a work item.
- **Add a streaming or polling progress API for retrieval and ranking.** Rejected. The current draft is a single bounded request/response, and exposing phase events would add lifecycle, cancellation and transport contracts without improving retrieval quality. Client-side stages provide visual orientation and remain explicitly advisory.
- **Replace the saved draft with placeholder values while loading.** Rejected. It risks losing an enhance-mode draft on failure or stale state from a cancelled request. Placeholders are presentation layered over unchanged state.
- **Use an animation-only loading treatment.** Rejected. Motion alone is inaccessible and gives no useful indication of what the system is doing. The frontend keeps static stage text and bounded progress semantics for reduced-motion users and assistive technology.
- **Server-owned sparse retrieval, lexical ranking, and best-effort fallback.** Chosen. It preserves the offline-session architecture, is deterministic and testable, and gives the request a bounded benefit without making docs availability a new failure mode.

## Consequences

- **Good:** generated work items can use repository terminology and recorded decisions while the Copilot session remains tool-less and offline.
- **Good:** deterministic lexical selection and fixed budgets make tests and performance regressions straightforward to review.
- **Good:** missing or slow context preserves the existing generate/enhance experience and timeout.
- **Good:** a cache keyed by repository revision avoids rereading unchanged trees on every request.
- **Good:** the owner gets immediate, understandable feedback throughout an otherwise silent request without adding a network protocol or exposing internal repository sources.
- **Cost:** the factory now materializes and owns a narrowly sparse documentation cache, including refresh, expiry, path validation, authentication cleanup, and cache tests.
- **Cost:** repository documentation crosses into the factory process before reaching Copilot, so the affected trust-boundary and architecture documentation must name that boundary and its non-sensitive observability.
- **Risk:** lexical matching can select a less semantically relevant document. Heading/path weighting, ADR preference, deterministic truncation, and owner review mitigate but do not eliminate this.
- **Risk:** repository text can contain prompt-injection attempts. The tool-less session, labelled fence, explicit reference-only instruction, schema check, neutralizer, and owner review are defense in depth; they are not a reason to treat repository text as trusted.
- **Risk:** optimistic client stages can be mistaken for exact server progress. The UI presents them as working guidance, caps the bar below completion, and atomically returns to the validated result or prior draft.
- **Risk:** a stale animation timer can alter a later request or hide an error. The state controller is keyed to a request and clears on every terminal or superseding lifecycle event.
- **Follow-up:** `repo-doc-cache` establishes safe sparse discovery and invalidation; `rank-doc-context` supplies deterministic selection; `integrate-doc-prompt` wires cancellation, fencing, labels, and logging; `optimistic-draft-loading` adds accessible visual feedback without changing the wire contract; `document-doc-grounding` updates the architecture and verification evidence for issue #78.

## Diagrams

```mermaid
flowchart LR
    R[Connected repository default branch] -->|sparse, allow-listed refresh| W[Factory docs working copy]
    W --> I[Bounded documentation index]
    I --> S[Deterministic relevance and budget selection]
    S -->|fenced reference data| P[Existing work-item prompt]
    P --> C[Offline tool-less drafting session]
    B[Issues composer] -. request starts .-> U[Optimistic extracting/ranking/building cues]
    C -->|validated draft result| B
    U -->|success or failure clears cues| B
    S -. missing, stale, or too slow .-> F[Idea-only fallback]
    F --> P
```

## Amendments

None.

## References

- [ADR 0010: three runtimes](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)
- [ADR 0014: offline work-item drafting](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md)
- [ADR 0023: untrusted repository and agent text](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
- [Factory-managed runtime and drafting design](../../superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md)
- [Threat model](../../architecture/threat-model.md)
- [S4: draft and publish a work item](../../architecture/diagrams/s4-draft-and-publish-a-work-item.md)
- Issue #78: ground AI drafting in repository documentation and ADRs
