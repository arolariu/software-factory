---
status: proposed
date: 2026-12-06
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Expose the current run pull request as a run-header link

The run detail portal renders an **Open PR** navigation action only when the
current run detail contains a pull request. The action uses the pull request
URL supplied by the existing run API, and is otherwise absent. It is a
read-only navigation affordance and does not participate in pull request
creation or lifecycle state.

## Context

Issue #82 asks the run view to place an external **Open PR** action beside the
existing **Open issue** action. The run detail API already exposes
`RunDetail.pull` as a nullable object containing the current pull request
number and provider URL, and the server derives it from the current
`RunRecord.pull`.

The detailed run page is a Svelte view and already renders:

- **Open issue** as a native anchor in `header-actions`;
- the current pull request URL in its summary and merge surfaces; and
- a waiting message when `detail.pull` is `null`.

No persistence or API addition is needed. Reusing the nullable contract also
handles pull request creation and replacement through the page's normal
detail refresh. ADR 0002 requires the portal to consume the shared wire
contract and leaves presentation behavior in the Svelte view.

## Decision

1. The run detail header MUST present **Open PR** as a sibling of the existing
   **Open issue** action.
2. **Open PR** MUST be a native anchor. It MUST use the existing
   `control-link` class, external-link icon, visible accessible label, native
   keyboard focus, `target="_blank"`, and `rel="noopener noreferrer"`.
3. The anchor's `href` MUST come directly from the current
   `RunDetail.pull.url`. The portal MUST NOT construct a provider URL from a
   repository name, pull request number, or any inferred host.
4. If `RunDetail.pull` is `null`, the action MUST NOT be rendered. No disabled
   link, placeholder href, or ad hoc tooltip is introduced.
5. **Open PR** MUST remain derived presentation state. No client-side copy is
   retained, and a refreshed run detail replaces the action's URL as part of
   the existing reload.
6. The existing **Open issue** anchor, its label, URL, and behavior MUST remain
   unchanged.
7. Focused Svelte browser tests MUST verify the current pull URL and external
   link attributes when a pull exists, and no pull link when one does not.
8. This decision MUST NOT add or change persistence, API fields, run state
   transitions, external writes, or pull request lifecycle handling.

## Alternatives considered

### Add the pull request URL to the run row contract

Rejected. Run detail already carries the authoritative nullable pull request
and its provider URL. Adding a duplicate field would create two UI sources and
increase drift without improving the current data flow.

### Construct a GitHub URL from the repository and pull number

Rejected. The API already provides a canonical provider URL, and constructing
it would duplicate connector knowledge in the portal and become wrong for
other hosts or changed repository ownership.

### Show a disabled button before the pull request exists

Rejected. There is no tooltip or disabled-link pattern on the neighboring
action, while the page already displays that the pull request is pending.
Omitting the link provides no dead control and cannot emit an empty URL.

### Extract a shared external-action component

Rejected for this issue. Two adjacent anchors are a small, local addition,
and creating a generic component would expand the change without solving an
existing duplication problem across the portal.

### Change PR lifecycle state to guarantee a URL exists

Rejected. Pull request creation has legitimate in-progress and unavailable
states. Navigation must safely reflect the current run data rather than
changing orchestration.

## Consequences

### Positive

- The owner can move from a run to its current draft pull request with one
  action.
- The portal continues to trust one canonical URL from the server contract.
- A run whose pull request changes or is recreated points to the refreshed
  pull request without client-side migration.
- Runs without a pull request never expose an invalid or misleading link.
- No backend, persistence, trust-boundary, or external-write behavior changes.

### Costs and risks

- The visible PR action can briefly disappear when a refreshed detail has no
  pull request; that reflects the server-authoritative state and is safer
  than preserving stale client data.
- The two header actions repeat a small amount of anchor markup, intentionally
  keeping this narrow UI decision local and easy to review.
- External navigation remains provider-dependent; the factory displays but
  does not validate the lifetime of a provider URL after navigation.

## References

- Issue #82: Add "Open PR" external link button to the run view.
- [ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md)
- [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)
- [Portal control-room design](../../superpowers/specs/2026-11-28-portal-control-room-design.md)
- [Glossary](../../../GLOSSARY.md)
