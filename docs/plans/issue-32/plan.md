# Plan for issue #32: Test

## Problem

Issue #32 is titled "Test" and has no description or comments. It states no
behaviour to change, so the plan is deliberately minimal and treats the issue
as a trial of the planning and run flow.

## Goals

- Record what is known and unknown about the issue.
- Give the requester one small, reviewable piece to approve or reject.

## Non-goals

- No change to server, portal, schema or runtime code.
- No new feature, flag or switch (ADR 0011).

## Approach

Implement a single piece that records the issue's outcome in the pull request
and confirms the run flow completes end to end. If the requester has a real
requirement, they should amend the issue and request a new plan before
approving.

```mermaid
flowchart LR
  Issue["Issue #32 (no description)"] --> Plan["Plan: plan.md and adr.md"]
  Plan --> Approve{"Requester approves?"}
  Approve -- yes --> Piece["Piece: confirm-run-flow"]
  Approve -- no --> Amend["Amend issue, replan"]
  Piece --> Review["Review of the pull request"]
```

## Risks

- The intent of the issue is unknown, so an approved piece may not match it.
  Mitigation: the piece is small and changes no product code.

## Revision note

The requester reviewed this plan and asked for no changes to its content. This note only records that review.

## Pieces

1. `confirm-run-flow`: record the outcome of the trial run in the pull request.

```json
{
  "summary": "Issue #32 ('Test') has no description, so no product change can be planned. The plan has one small piece that confirms the plan-approve-implement-review flow completes without touching product code. If a real requirement exists, amend the issue and replan before approving.",
  "pieces": [
    {
      "id": "confirm-run-flow",
      "title": "Confirm the run flow for issue 32",
      "scope": "Record in the pull request description that the plan, approval and implementation steps completed for issue #32. Change no server, portal, schema or runtime code, and add no flags. Leave any real feature work to a future issue with a description.",
      "acceptanceChecks": [
        "The pull request diff changes no file under src/ or any migration",
        "The pull request description says what was confirmed and includes Closes #32"
      ],
      "dependsOn": []
    }
  ]
}
```
