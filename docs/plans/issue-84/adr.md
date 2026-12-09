---
status: proposed
date: 2026-12-06
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Open Software Factory runs from pull requests

## Context

- The Pull Requests page currently displays a Checks column and fetches detailed
  check runs when a row is expanded. It offers no direct route from a pull
  request back to the Software Factory run that created or is managing it.
- The runs overview already returns active and terminal runs with `connectionId`,
  `runId`, `createdAt`, `updatedAt`, and a normalized pull-request URL and
  number. The browser can join that read model to the connector-owned
  pull-request snapshots without writing a denormalized association.
- A pull-request number is unique only inside one repository. Branch names can
  be reused, are not part of the public run-overview DTO, and are therefore
  unsuitable as the primary identity.
- A manually created pull request has no run. More than one run can
  theoretically reference the same pull request, so a missing or ambiguous
  relationship needs an explicit deterministic result.
- ADR 0021 assigns pull-request snapshot ownership to connectors and run
  ownership to the runs module. This change should not make either module write
  the other's table.
- Pull-request check information is still used separately inside run readiness
  and live pull-request review. The repository checks endpoint reached by the
  Pull Requests row is a distinct read path used only by the column and expanded
  details being removed.

## Decision

1. The Pull Requests page joins existing pull-request snapshots to the existing
   run-overview response. It does not add a run field to connector rows, a new
   endpoint, a migration, or a persisted association.
2. The join is owned by one pure client helper. A run is a candidate only when
   its `connectionId` equals the pull request's connection id. A normalized
   exact pull URL matches first; the numeric pull key is a repository-scoped
   fallback.
3. If multiple candidates match, the helper returns the run with the greatest
   `createdAt`, then `updatedAt`, then run id as deterministic tie breakers.
   "Newest" therefore means newest run, not the run with the latest incidental
   update.
4. The Pull Requests page requests the ten-year runs overview so both active and
   retained completed runs are eligible. If that auxiliary request is
   unavailable, pull-request snapshots still render and every row takes the
   no-association state.
5. Each matching row renders an Open run action targeting the existing
   `/runs/:runId` route. Its accessible name includes the repository and pull
   request number. Unmatched rows retain a disabled Open run action with an
   explanatory native tooltip and never derive a partial destination.
6. Native buttons or links provide keyboard interaction. The action reuses the
   established compact row action style and the application's visible
   focus-visible treatment.
7. The Checks column, failing-check filter, check summary field, checks detail
   fetch, repository checks endpoint, and checks-only provider code are removed
   from the pull-request read surface. Run readiness continues to use the
   runs-specific check ports and data.
8. Visual before-and-after screenshots are evidence for the UI implementation
   piece. The implementer captures, attaches, captions, and includes both
   images in the pull request; no image bytes or attachment service state
   enters the factory.

## Alternatives considered

### Add `runId` to every pull-request snapshot row

Rejected. It would make the connector sync layer query runs-owned data or
duplicate a relationship that can be changed by the run engine. That crosses
the module ownership boundary and leaves denormalized values stale when a run
is retried or replaced.

### Add a dedicated pull-request-to-run endpoint or table

Rejected for this requirement. The existing run overview already contains the
identity fields needed by the portal, and a new endpoint or table would require
contract, retention, and migration design without improving the current result.

### Match only by PR number

Rejected as the primary rule. It is unsafe across repositories and can collide
with reused or reloaded fixtures. Repository connection is required, and an
exact URL is the strongest available match. Number remains a bounded fallback
inside the same connection for normalized-provider compatibility.

### Match by source branch

Rejected. Branches are not stable unique identifiers, can be reused, and are
not present in the public runs overview. PR URL and repository-scoped number
directly express the requested association.

### Request every run detail to inspect piece PRs

Rejected. It would turn the Pull Requests page into an N+1 request loop and
still need a contract rule for historical and replacement PRs. The current
supported run read model exposes the run-level pull request needed for this
page. A future runtime that represents multiple pull requests can amend the
overview DTO rather than introduce detail fan-out.

### Open a filtered Runs page instead of a run detail

Rejected. The issue requires opening the Software Factory run that contains or
is currently handling the PR, and the existing detail route provides that
information directly. A hidden or broken route is also prohibited, so unmatched
rows remain disabled.

### Keep the checks endpoint for hypothetical future callers

Rejected. No application caller remains after the UI change, and retaining a
checks-only provider contract would add provider traffic, tests, schemas, and
error handling that violate the request to remove unused Checks code. Run check
handling remains intact in its owning module.

## Consequences

### Positive

- Pull requests have one direct, repository-safe route to their active or
  completed run.
- Manual pull requests are represented honestly with an accessible disabled
  action and no broken navigation.
- Multiple historical matches resolve predictably to the newest run.
- The read-only join reuses existing APIs and respects connector/run table
  ownership.
- The Pull Requests tab stops issuing and maintaining a provider checks read
  that it no longer uses.
- Native link/button semantics and the existing visual language provide
  keyboard access and a visible focus state without a custom control.

### Costs and risks

- The browser depends on a complete enough run overview to find old terminal
  runs. The ten-year window covers retained data, but a run outside that
  selected range would appear unmatched until the API's retention/query design
  changes.
- A transient overview failure temporarily disables linked actions even when
  a run exists. The pull-request page remains usable, and the existing refresh
  lifecycle can recover on a later read.
- Exact URL normalization must remain provider-aware enough to tolerate harmless
  trailing punctuation without treating two repositories as equal. Tests
  define and constrain that behavior.
- Removing an internal checks endpoint is a contract change for any external
  consumer not present in this repository. The portal API is internal to the
  factory, and repository search shows the sole caller is the component being
  changed.
- Future BYOC or multi-PR run views may need to expose each piece's pull-request
  reference in the run overview. They should extend the same helper input rather
  than introduce branch inference or a connector-owned back-reference.

## Follow-ups

Implementation updates only the focused run resolver, Pull Requests
component/tests, pull-request API/provider checks cleanup, and directly related
architecture cross-reference if the removed contract changes architecture
documentation. A separate migration, settings flag, state transition, or run
view change is not expected.
