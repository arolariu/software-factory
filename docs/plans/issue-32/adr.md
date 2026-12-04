# ADR: Handle the empty issue #32 with a minimal plan

## Context

Issue #32 ("Test") has no description and no comments. There is no stated
requirement to implement. ADR 0011 forbids feature flags and preview modes, so
an invented feature cannot be hidden behind one.

## Decision

Plan one piece that changes no product code and only confirms the run flow.
Real work waits for an issue that has a description.

## Alternatives considered

- Invent a feature from the title: rejected, it would guess at intent.
- Plan no pieces: rejected, a plan needs at least one piece.
- Close the issue without a plan: rejected, the requester asked for a plan.

## Consequences

- The pull request carries no product change and is cheap to review.
- The requester can amend the issue and replan at no cost.
