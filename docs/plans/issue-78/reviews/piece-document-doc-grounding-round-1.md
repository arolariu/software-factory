# Documentation grounding review: round 1

The ADR-to-session integration test and `npm run check` pass under Node 24.22.3. The earlier implementation run also passed six focused browser transition tests, but full server and UI coverage runs failed. In this review, the migration failures reproduced: two assertions expect schema version 18 while migration produces 19. The earlier UI coverage run reported six failures in create-flow, typography and run-launch tests.

The API-based source is the decision in `adr.md`; describing a local checkout as implemented would be inaccurate. The acceptance wording still needs reconciliation with that decision.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "README.md",
      "line": 26,
      "summary": "Onboarding omits the repository Contents read permission needed to retrieve private GitHub documentation.",
      "suggestion": "Document Contents read access as a grounding prerequisite, including the hosted and configured GitHub App setup guidance. Explain that missing access causes idea-only fallback."
    },
    {
      "severity": "medium",
      "path": "docs/plans/issue-78/plan.md",
      "line": 249,
      "summary": "The acceptance check still requires a local docs working copy, although the decision and implementation use GitHub REST reads without a checkout.",
      "suggestion": "Reconcile the plan and acceptance wording with the API-based decision and its supported roots, so reviewers can assess the actual architecture without inventing a working copy."
    },
    {
      "severity": "low",
      "path": "docs/architecture/diagrams/s4-draft-and-publish-a-work-item.md",
      "line": 19,
      "summary": "The current endpoint is shown inside a sequence that first creates a planned persistent draft and returns a draft id.",
      "suggestion": "Separate the current POST issues/draft request and its response from the planned versioned draft sequence, so the diagram does not imply the current endpoint stores a draft before retrieval."
    },
    {
      "severity": "medium",
      "path": "src/server/persistence/migrations.test.ts",
      "line": 306,
      "summary": "The required full verification is not green: two migration tests expect version 18 after version 19 is applied, and the previous browser coverage run also failed six tests.",
      "suggestion": "Resolve or separately land the existing verification blockers, then rerun the pinned-Node coverage command and record passing server and browser results before marking this acceptance check complete."
    }
  ]
}
```
