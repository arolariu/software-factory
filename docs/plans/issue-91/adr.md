---
status: proposed
date: 2026-12-06
supersedes: []
superseded_by: []
amends: ["0018"]
amended_by: []
---

# Store work-item screenshots in the target repository and proxy only their preview

The create work-item composer uploads an image through the factory to a
factory-reserved branch in the selected target repository. The server validates
the image, records an idempotent receipt, returns a token-free GitHub URL pinned
to the commit, and publishes that URL as Markdown in the issue. The portal
previews only a receipt-bound image through an authenticated same-origin
factory endpoint.

## Context

- Issue #91 requires paste, drag/drop and file-picker uploads, server content
  validation, a 10 MB/10-image default, cursor-aware insertion, preview, and a
  working image in the created issue, including for private repositories.
- `IssuesPage.svelte` currently sends JSON containing title, optional Markdown
  body and labels to `/api/connections/:id/issues`. `portal.ts` uses the
  owner's grant and posts the body through GitHub's issue API.
- GitHub's public issue API does not expose a durable issue-attachment upload
  operation. Data URIs are stripped or rendered unreliably and do not provide a
  durable private image URL.
- ADR 0002 keeps the portal on the factory origin. ADR 0022 keeps provider
  tokens in the vault and out of DTOs, URLs and files. ADR 0023 treats platform
  images/text as untrusted and currently requires the portal to sanitize
  Markdown. ADR 0015 requires platform writes to pass through the connector.
- ADR 0004 stores durable application state in `factory.sqlite`. Image bytes
  do not need a second factory blob store if the target repository is the
  durable host.
- The target repository already supplies the access boundary. A repository
  image URL pinned to a commit can survive branch changes without exposing a
  factory session cookie or GitHub token.

## Decision

1. A screenshot uploaded from the create work-item description MUST be
   committed by the factory, under the owner's authenticated connection, to a
   dedicated `software-factory/issue-attachments` branch and
   `.software-factory/attachments/` path in the target GitHub repository.
2. The issue body MUST reference the image with a token-free GitHub repository
   URL pinned to the upload commit SHA. It MUST NOT reference a moving branch
   URL, `data:` URI, arbitrary third-party URL supplied as a receipt, or a
   `raw.githubusercontent.com` URL as a substitute for private repository
   authorization. The URL MUST use the connected GitHub host, so the same
   contract covers github.com and supported GitHub Enterprise hosts.
3. The server MUST validate decoded bytes, not only extension or declared MIME.
   Only signatures for PNG, JPEG, GIF and WebP are accepted. The detected type
   MUST agree with the declared MIME and determine the stored extension.
4. One generated path derived from a request/content hash or UUID MUST own the
   stored file. The original filename MAY be retained only as bounded,
   sanitized display metadata and MUST NOT select a directory or extension.
5. The upload request MUST carry a client request id and composer batch id.
   Their combination MUST be unique per owner and connection. The server MUST
   reserve an attachment effect before the GitHub write, record
   `in_flight`/`confirmed` and treat a lost outcome as `uncertain`. This amends
   ADR 0018's effect uniqueness domain for the pre-persistent work-item
   composer: the key is `(owner, connection, upload batch, upload_attachment,
   request id)`. A repeated owner request MUST reconcile path/commit evidence
   and MUST NOT issue a blind duplicate commit. It MAY reperform only after
   evidence proves absence, with at most three owner attempts.
6. `factory.sqlite` MUST hold only attachment effect/receipt metadata: owner,
   connection, batch/request ids, validated type, size, sanitized display name,
   repository path, blob/commit SHA, issue URL, attempt count and
   reserved/in-flight/confirmed/uncertain/failed/abandoned state plus bounded
   evidence (kind, observed provider ref/path/blob/commit and observation
   time). The key in rule 5 MUST be unique. One effect/receipt table owned by
   the repositories module is the source of truth; connector and publishing
   code MUST use its port. Image bytes remain in the repository, not the
   database, filesystem data directory or credential vault.
7. Each successful image MUST count against configurable defaults of 10 MiB
   per image and 10 images per work-item upload batch. The server is
   authoritative. The client MAY reject earlier to avoid an upload and MUST
   show the same clear error.
8. The portal MUST create an inline upload placeholder before the request and
   replace only that unique placeholder on success. It MUST remove only that
   placeholder on failure. It MUST NOT restore an old full-body snapshot or
   lose edits made after the request started.
9. Preview MUST use an authenticated same-origin proxy that accepts only an
   owned receipt id for the current connection, fetches the exact recorded
   path/commit with the owner grant, and returns only a validated image type
   with `no-store` and `nosniff` protections. The preview mapping MUST be a
   temporary client concern; the description itself keeps the GitHub URL.
10. Create work item MUST receive the ids of uploads whose stable URLs are
    still referenced in the current body. The server MUST verify ownership,
    connection, active batch, count and an exact canonical image destination
    after neutralization. Duplicate ids/URLs, a different commit/path or a
    foreign receipt MUST fail. A stored receipt whose Markdown was removed
    MUST NOT make submission fail.
11. Uploads and issue publication MUST pass through the GitHub connector with
    the existing text neutralizer and no token in logs, events, DTOs, URLs,
    Markdown or tests. The preview proxy MUST NOT become a general URL fetcher.
12. Mutations to one repository's attachment branch MUST be serialized inside
    the factory process, whose data-directory lock guarantees one process per
    database. Generated paths MUST be unique. Unexpected branch history MUST
    never be reset, rewritten or deleted. Ref/path conflicts or unknown
    provider outcomes MUST be reconciled from provider evidence rather than
    retried concurrently or blindly.
13. The attachment branch and the dedicated path MAY accumulate orphaned
    assets from abandoned drafts. The factory MUST NOT add automatic external
    cleanup in this change because an uncertain cleanup is another provider
    write; orphan retention MUST be documented and MUST NOT block issue
    creation.

## Alternatives considered

### Commit to a dedicated path on the default branch

Simpler file creation and image URLs. Rejected because every attachment would
create an ordinary default-branch commit and could trigger repository
automation before the owner creates the issue. A factory-reserved branch
isolates that write while preserving repository authorization and durability.

### Store images in the factory data directory and serve stable URLs

This avoids repository commits, but a GitHub-rendered image needs GitHub to
fetch the URL without the factory portal cookie. A public or unguessable URL
cannot enforce repository membership, while an expiring signed URL eventually
breaks old issues. Backups, retention and storage quotas would also become new
factory object-store concerns. Rejected.

### Use a third-party image host

Rejected. The issue explicitly prefers no additional service, and it would
move private repository context outside the owner's selected platform.

### Use data URIs only for draft preview

This may display a local image, but it cannot satisfy publication and GitHub
does not render these URLs reliably. A 10 MB image also makes the issue body
and request much larger. Rejected except as a concept that informed the
same-origin preview boundary.

### Embed a browser object URL in the description

Rejected. A `blob:` URL exists only in one browser session and is unavailable
to the server, GitHub and any later viewer. It is also intentionally outside
the current Markdown URL allowlist.

### Return a backend URL in the issue and authorize it from the user's GitHub session

Rejected. The factory does not receive a GitHub browser session, GitHub's
image proxy does not carry the factory portal cookie, and adding a token or
long-lived signing secret to the issue URL would violate the security model.

## Consequences

- **Good:** Screenshots survive after issue creation and use the private
  repository itself as the access boundary, with no third-party service or
  client-visible credential.
- **Good:** Commit-pinned URLs remain stable even if the attachment branch is
  later advanced, and server-side magic/type checks cover spoofed uploads.
- **Good:** The same receipt gives the portal an authorized preview and the
  publisher an exact, connection-bound set of links.
- **Cost:** A separate attachment branch gains blobs/commits for each upload
  and retains abandoned files. The implementation needs receipt persistence,
  branch/content REST handling and a narrow authenticated preview proxy.
- **Risk:** GitHub's private repository raw/image route can differ from a
  public repository route. The integration/e2e proof MUST verify a
  private-repository-shaped flow, and the PR MUST record an authenticated
  private smoke proof that checks the request/auth result and nonzero rendered
  pixels for a real authorized viewer on the connected GitHub host before
  implementation is accepted.
- **Security:** The preview is a constrained receipt lookup, not an SSRF
  surface: neither the client path nor URL chooses the provider fetch target.
- **Follow-ups:** Implement the receipt migration, GitHub upload connector,
  authenticated preview/publication binding and composer flow, then update the
  data-model, threat-model, architecture overview and diagram as issue #91's
  plan specifies.

## Diagrams

See the end-to-end sequence diagram in [the issue plan](plan.md).

## References

- [ADR 0002: A Svelte static app on the factory origin](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md)
- [ADR 0004: Embedded SQLite with a separate vault](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md)
- [ADR 0014: Draft and publish work items](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md)
- [ADR 0015: One connector per platform](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md)
- [ADR 0018: One state machine and effect ledger](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)
- [ADR 0022: Short-lived owner grant tokens](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)
- [ADR 0023: Untrusted text and trust boundaries](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
- [Architecture data model](../../architecture/data-model.md)
- [Threat model](../../architecture/threat-model.md)
- [Issue #91 implementation plan](plan.md)
