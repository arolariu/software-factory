# Allow screenshots in a new work item's description

## Problem

The create work item composer accepts only text in its description. The owner
cannot paste, drop or choose a screenshot, and the GitHub issue API has no
general-purpose endpoint for uploading an image that belongs to an issue.
Sending the image only as a data URI would not satisfy the private-repository
or durability requirements.

The implementation must add the complete owner flow without putting GitHub
tokens in the browser, weakening Markdown sanitization, changing the work-item
editor elsewhere, or changing how Generate with AI works.

## Goals

- Accept PNG, JPEG, GIF and WebP screenshots from clipboard paste, drag and
  drop, and an accessible file picker.
- Apply one 10 MB per-image limit and one 10-attachment limit per new work
  item, with clear, announced errors and no description loss.
- Validate image bytes and MIME type on the server, not just the client or the
  filename. Never trust an original filename as a path.
- Show a pending placeholder and upload progress, then insert
  `![screenshot](url)` at the saved cursor position.
- Render a safe preview before publication and render the same image in the
  resulting GitHub issue, including in a private repository.
- Bind uploaded images to the selected connection and publish a body that
  references only stable, token-free URLs for those images.
- Let the owner remove an image by removing its Markdown reference. An image
  left on the upload branch after that edit must not block submission.
- Cover validation, insertion, failure recovery, accessibility, and the
  upload-to-issue flow with existing Vitest and Playwright infrastructure.

## Non-goals

- Attachments in another form or in the issue edit/detail view.
- Non-image files, video, image editing or annotation.
- Sending images to Copilot or changing Generate/Enhance with AI behavior.
- A general factory object store, cross-provider attachment model or deletion
  workflow for already published issues.
- Support for Azure DevOps work-item creation from this composer.
- A public attachment CDN or a third-party hosting service.

## Approach

### Repository-backed storage

The factory commits each accepted screenshot to a dedicated attachment branch
in the target GitHub repository, for example
`software-factory/issue-attachments`. Files live below a dedicated directory
such as `.software-factory/attachments/` and receive an extension derived from
the detected media type plus a collision-resistant content/request hash or
UUID. The original filename remains, at most, bounded display metadata; it is
never used to construct a path.

An upload is an owner action through the existing authenticated GitHub
connector/client. The server decodes a bounded request, checks its byte count,
validates the declared MIME type against PNG/JPEG/GIF/WebP signatures, and
rejects mismatches, unsupported files and a count above the limit. Central
constants own both limits so the portal and server do not drift.

The upload result records one durable attachment effect/receipt in
`factory.sqlite`, owned by the repositories module: request id, owner,
connection, upload batch, detected type, size, sanitized display name, path,
branch, blob SHA, commit SHA, attempt count and
`reserved`/`in_flight`/`confirmed`/`uncertain`/`failed`/`abandoned` state. It is
the same reserve-perform-confirm discipline used by the run/draft effect
ledger; this issue ADR extends ADR 0018's keying domain to the owner command
scope. The key is `(owner, connection, upload batch, upload_attachment, request
id)`, never a client filename. Image bytes are never stored in the effect.

A deterministic request/path key makes a repeated owner request reconcile the
exact prior effect instead of blindly committing twice. Confirmation stores
bounded evidence: evidence kind, observed provider reference, path, blob SHA,
commit SHA and observation time. Once an unknown write is possible, an owner
retry performs a recheck of the deterministic path and recorded GitHub
reference. `path_confirmed` settles the effect only when the bytes and blob SHA
agree; `path_absent` allows another attempt, at most three in all. Other reads
leave the effect uncertain and show a recoverable error. Explicit composer
cancel/connection change abandons an unsettled batch attachment; restart
reconciles only when the owner retries the same command.

A confirmed receipt returns a URL pinned to the resulting commit, using the
connected GitHub host (including an Enterprise host):

`https://<github-host>/<owner>/<repository>/raw/<commit-sha>/<safe-path>`

This is a stable GitHub repository URL, contains no access token or signature
secret, and remains protected by the repository's normal private-access
controls. The attachment branch is separate from the default branch, so an
upload does not trigger the normal default-branch workflow path. Orphan
receipts and commits are harmless: they are not copied into an issue unless
the current description references them, and no background cleanup write is
attempted.

The data-directory instance lock guarantees one factory process per database.
Within that process, the attachment connector owns a per-repository mutation
lock for this branch. It holds that lock from ref/path verification through
the commit request. The GitHub operation creates a generated path and never
updates an existing file; generated paths plus the process lock prevent local
overwrites, while GitHub's serialized ref creation/commit response is followed
by an exact content read at the provider reference. The branch may already
contain unrelated history, and that history is never reset, rewritten or
deleted. A ref/path conflict or unexpected history is surfaced and reconciled;
the connector does not race or retry blindly.

### Upload and preview boundary

The portal sends uploads only to the factory origin under the existing
authenticated session, Origin and CSRF checks. It tracks one upload-batch
identifier for the composer and disables submission while an upload is in
progress.

For local preview, the factory serves an authenticated, same-origin image
proxy for a receipt owned by the current requester and connection. It fetches
the pinned repository image with the owner grant and streams only the
validated image with `nosniff` and a fixed type. The preview copy of the
Markdown maps known repository image URLs to that same-origin proxy; the
actual description and issue payload retain the stable GitHub URL. This avoids
GitHub cookies in the portal, prevents untrusted arbitrary `data:`/`blob:`
URLs, and keeps the browser/Markdown sanitizer's current same-origin image
policy. `MarkdownPreview` gets a receipt-aware mode that permits only images in
an explicit same-origin URL map; arbitrary Markdown images stay stripped in
the default mode used by platform text.

The published issue itself uses the pinned GitHub URL. GitHub and users with
repository access render it through GitHub's authenticated repository access;
the factory never stores an access token in the Markdown or URL.

### Composer behavior

Extract the description attachment behavior into a focused helper or small
Svelte component rather than duplicating selection logic. It will:

1. capture the textarea selection when paste, drop or file-picker selection
   starts;
2. reject disallowed or oversized local candidates before making a request;
3. use the server as the authority for MIME/content validation and count;
4. insert an inline, uniquely identified pending placeholder;
5. replace only that placeholder with the Markdown image on success;
6. remove only that placeholder and announce a failure without replacing any
   surrounding owner text;
7. preserve independent edits made after upload started; and
8. expose a labelled keyboard-operable attach button and a live alert/status
   region.

The upload helper accepts one or more File values from the clipboard, drop
event or picker. It serializes no secrets and does not alter AI payloads. The
owner may switch to Preview while a prior successful upload exists, and the
preview renders through the authenticated proxy.

At Create, the portal sends the current body and the ids of successful
attachments still referenced by the body. The server binds every id to the
same owner and connection, enforces the count, verifies that its stable URL is
the destination of exactly one Markdown image after neutralization, and
rejects duplicate ids or a different commit/path. The text passes through the
existing GitHub boundary before the issue is created. Removing Markdown removes
the id, so an orphaned repository asset cannot make creation fail.

```mermaid
sequenceDiagram
  actor Owner
  participant Composer as Issues composer
  participant Factory as Factory attachment API
  participant DB as factory.sqlite
  participant GitHub as Target repository

  Owner->>Composer: Paste, drop or choose image
  Composer->>Composer: Insert local upload placeholder
  Composer->>Factory: Authenticated upload + batch/request id
  Factory->>Factory: Check 10 MB, type signature and per-batch count
  Factory->>DB: Reserve or recover receipt
  Factory->>GitHub: Commit image to attachment branch
  GitHub-->>Factory: Blob path and commit SHA
  Factory->>DB: Confirm stable URL and receipt
  Factory-->>Composer: Receipt, pinned URL, preview URL
  Composer->>Composer: Replace only its placeholder
  Composer->>Factory: GET same-origin authenticated preview
  Factory->>GitHub: Fetch pinned private-repository image
  GitHub-->>Factory: Validated image bytes
  Factory-->>Composer: Fixed-type image response
  Owner->>Composer: Create work item
  Composer->>Factory: Body + referenced attachment ids
  Factory->>Factory: Bind ids/URLs, count and current references
  Factory->>GitHub: Create issue with image Markdown
```

## Risks and mitigations

- **Private images may not render from an unauthenticated URL.** Use a URL on
  GitHub's repository web origin pinned to a commit SHA, not
  `raw.githubusercontent.com` or a public factory object URL. The
  authenticated issue renderer and an authorized repository viewer are the
  supported viewers. Confirm both the HTTP/auth sequence and rendered pixels
  against a private test repository, for github.com and the configured GitHub
  host shape, in the pre-merge smoke proof.
- **A pasted file can lie about extension or MIME.** Inspect signatures for
  all four allowed formats server-side and require the detected signature to
  agree with the claimed type. Generated paths never use the client name.
- **A network failure can leave a commit whose response was lost.** Give every
  upload a deterministic request/path and persist a receipt state before the
  connector call. Reconcile on the same path/commit evidence instead of a
  blind duplicate commit.
- **An upload can finish after the owner types more text.** Replace a unique
  placeholder token in the current body only if it still exists. Never restore
  a captured full-body snapshot.
- **Preview can become an arbitrary URL fetch proxy.** The preview route
  accepts only a stored receipt id, rechecks the requester and connection,
  fetches only its committed path at the recorded commit, and sends only an
  allowed image type.
- **A branch named by this feature can collide with owner work.** Use a
  factory-reserved branch and contents path, serialize mutations per
  repository, use generated paths that never overwrite a file, and pin issue
  links to the exact commit rather than the moving branch. A branch/ref
  conflict is reconciled or surfaced; it is never blind-retried.
- **An attachment commit adds repository history.** This is the explicit
  trade-off for private, durable, first-party storage. The dedicated branch
  avoids default-branch noise, and original filenames and factory metadata are
  not placed in that branch.
- **A removed reference leaves repository bytes.** Orphaned attachments are
  intentionally harmless and are retained because automatic external cleanup
  would be another provider write with uncertain failure/recovery semantics.

## Verification strategy

Use existing Vitest server/shared tests, Vitest browser mode and Playwright.
Focused tests will cover:

- PNG/JPEG/GIF/WebP acceptance and spoofed, truncated, unsupported, oversized
  and over-count rejection;
- traversal, control-character and collision handling for display names and
  generated paths;
- idempotent/reconciled GitHub uploads and the pinned private-repository URL;
- exact owner-command effect keys and transitions, uncertain-result evidence,
  owner recheck and no duplicate commit across an owner retry/restart;
- placeholder replacement at a cursor, edits made during upload, upload
  failure, referenced-image removal and a submit-disabled busy state;
- paste, drag/drop and picker keyboard behavior, progress and accessible error
  announcements;
- preview proxy authorization, fixed media type, no-store/no-sniff behavior and
  refusal of arbitrary ids/paths;
- the final issue body with Markdown links and a mocked private GitHub flow
  from upload response to issue creation;
- no access token or original path in a returned DTO, URL, log or fixture.

Each implementation piece runs its focused tests first, then the affected
full suites. The final piece runs `npm run check`, `npm test`,
`npm run test:browser`, coverage and `npm run build` with the pinned Node
version. Before merge, the PR records one authenticated smoke proof in a
private test repository: upload a PNG, create an issue containing its exact
pinned URL, and confirm from another authorized viewer that the issue image
completes its HTTP/auth request and has nonzero rendered pixels. The smoke
also verifies the same URL construction at a GitHub Enterprise host boundary
if that host is available. That live proof is evidence for the storage
decision; the ordinary automated suite remains deterministic and mocked.

```json
{
  "summary": "Store screenshots on a factory-reserved branch in the target repository, pin issue Markdown to the resulting commit, and expose only an authenticated same-origin proxy for the pre-submit preview. Add shared limits and contracts, a validated/idempotent upload connector and receipt, connection-bound publication checks, and an accessible paste/drop/picker composer flow. Finish with private upload-to-issue, failure, preview, validation and accessibility coverage plus the affected architecture/data-model documentation.",
  "pieces": [
    {
      "id": "attachment-contracts",
      "title": "Define attachment limits, contracts and receipt persistence",
      "scope": "Add shared screenshot types, the configurable 10 MB and 10-image constants, request/response schemas and pure client/server validation helpers. Add a forward-only timestamped migration and one repositories-module attachment-effect store: owner, connection, batch, request id, sanitized display name, detected MIME, size, bounded host/issue URL/branch/path, blob/commit SHA, attempt count, state and bounded reconciliation evidence (kind, observed ref/path/blob/commit and time). Add the owner-command uniqueness key and guarded state transitions, and expose a narrow store port rather than direct table writes. Register the migration and update the data-model reference. No provider call or composer UI belongs in this piece.",
      "acceptanceChecks": [
        "PNG, JPEG, GIF and WebP signatures are accepted; spoofed, truncated and other image/file content is rejected",
        "The shared 10 MB and 10-image limits are used by all schema/client helper tests rather than duplicated literals",
        "Original filenames cannot control a path; generated paths are unique and extension-safe",
        "The migration is timestamped, registered and owned by one repositories-module store with bounded fields, evidence, guarded ledger states and unique (owner, connection, batch, kind, request-id) keys",
        "Unit tests cover byte-size, MIME/signature, filename and count boundaries"
      ],
      "dependsOn": []
    },
    {
      "id": "github-attachment-store",
      "title": "Commit attachments through the authenticated GitHub boundary",
      "scope": "Add an authenticated, CSRF-protected upload endpoint and repository connector/client method for issue screenshots. Reuse the selected connection's owner grant and GitHub REST client to reserve, perform and confirm the owner-command attachment effect, create or use the factory attachment branch under a per-repository mutation lock, commit a unique path, and return a host-aware commit-pinned GitHub URL plus a same-origin preview URL. Reconcile an uncertain retry by stored path/blob/commit evidence; allow at most three attempts only after proved absence. Add owner cancel/recheck semantics, authorization, server validation and per-batch count. Never overwrite/reset unexpected branch history and never blind-retry. Leave composer state and publication binding to later pieces.",
      "acceptanceChecks": [
        "An accepted upload is committed only to the attachment branch/path and returns a token-free URL pinned to the commit",
        "A repeated request id reconciles its effect and never blindly commits a duplicate, including after an uncertain response or restart",
        "Unauthorized, wrong-connection, oversized, spoofed, wrong-type and excess-count uploads fail before or without a confirmed commit",
        "Provider errors, rate limits and uncertain outcomes use typed, bounded responses without logging bytes, tokens or full filenames",
        "Route and connector tests cover serialized creation, bounded owner retry after proved absence, uncertain reconciliation, guarded state transitions and host-aware sanitized repository URLs"
      ],
      "dependsOn": [
        "attachment-contracts"
      ]
    },
    {
      "id": "publish-attachment-body",
      "title": "Bind uploaded images when publishing a work item",
      "scope": "Extend the create-issue wire type and existing GitHub work-item publisher to accept referenced receipt ids. Canonically match unique receipt ids and exact pinned image destinations after the existing text neutralizer, rejecting duplicate ids/URLs, a mismatched path/commit and any id outside the same owner, connection and active upload batch. Enforce the count and ignore removed/orphaned uploads. Pass the body through the existing issue endpoint, and add an authenticated same-origin receipt/image preview endpoint with fixed media type, nosniff/no-store headers and strict connection authorization. Do not alter AI drafting or other work-item forms.",
      "acceptanceChecks": [
        "Created issue Markdown contains each currently referenced stable attachment URL and renders no token",
        "A foreign, mismatched, duplicated or unreferenced id/URL cannot publish; canonical matching is applied after neutralization",
        "Removing an image reference leaves the orphan receipt/commit harmless and submission succeeds",
        "The preview endpoint serves only a bound receipt's validated image and rejects arbitrary ids, paths, origins and repositories",
        "Route and portal integration tests verify the upload receipts flow into the exact GitHub issue body, including a private connection"
      ],
      "dependsOn": [
        "github-attachment-store"
      ]
    },
    {
      "id": "composer-attachments",
      "title": "Add accessible paste, drop and picker attachments to the composer",
      "scope": "Extend only IssuesPage's create work-item description with paste, drag/drop and file-picker intake, a keyboard-operable labelled Attach screenshot button, an upload state, live progress/error text and cursor-aware placeholder insertion. Track successful receipts and add a receipt-aware MarkdownPreview mode that allows only an explicit map of pinned URLs to same-origin proxy URLs; keep arbitrary provider Markdown images stripped by the default sanitizer. Replace/remove a placeholder without restoring stale full text, disable publication while uploads are pending, preserve typed text on failure, and keep AI controls unchanged. Use existing styles and no new dependency.",
      "acceptanceChecks": [
        "Paste, drop and file picker each start an upload and insert ![screenshot](pinnedUrl) at the saved cursor position",
        "Oversized, wrong-type and excess-count candidates show a clear announced error without changing the existing description",
        "A failed upload removes only its placeholder and preserves edits made before or during the request",
        "Successful images render in the pre-submit preview through the authenticated same-origin URL",
        "The attach control is keyboard operable, labelled, status/alert announced and not copied into issue edit or AI-only controls",
        "Browser tests cover cursor insertion, pending publication, removal, concurrent edits and accessible failure/progress feedback"
      ],
      "dependsOn": [
        "github-attachment-store"
      ]
    },
    {
      "id": "attachment-verification",
      "title": "Prove and document the private upload-to-issue flow",
      "scope": "Add the end-to-end Playwright coverage that exercises picker or paste upload, same-origin preview, issue creation and the resulting private repository image Markdown without using a real secret in fixtures. Fill remaining unit/browser gaps for signature/count boundaries, path sanitization, idempotency, failure recovery and accessibility. Update the directly affected ADR index, architecture overview, data model, threat model and issue-storage sequence/diagram documentation with the limits, trust flow, preview proxy and orphan policy. Run all repository quality gates and leave unrelated code unchanged.",
      "acceptanceChecks": [
        "An end-to-end test covers upload, preview and creation with a private-repository-shaped mocked GitHub flow",
        "The final mocked issue body contains only the stable, token-free GitHub image Markdown currently referenced by the description",
        "Focused and full validation cover paste/drop/picker, MIME spoofing, limits, cursor insertion and failed-upload text preservation",
        "Documentation names the repository branch/path decision, effect-ledger transitions, 10 MB/10 limits, proxy trust boundary, private access behavior and orphan retention",
        "Before merge, an authenticated private-repository smoke proof shows a successful image request and nonzero rendered pixels on the exact pinned issue URL, including GHE URL behavior where available",
        "npm run check, npm test, npm run test:browser, coverage and npm run build pass on the pinned Node version"
      ],
      "dependsOn": [
        "publish-attachment-body",
        "composer-attachments"
      ]
    }
  ]
}
```
