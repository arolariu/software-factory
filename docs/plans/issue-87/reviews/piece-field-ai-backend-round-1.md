# Review: field-ai-backend, round 1

The piece provides a separate, authenticated `draft-field` route and
discriminated request/result schemas. The field drafter is isolated from the
whole-draft prompt: it uses one fenced, bounded context, one tool-less Copilot
turn, and no repository-document or recent-issue retrieval. Results are
field-specific, with raw-output and value bounds, neutralization, and exact
server-provided label/assignee validation.

Create and existing-issue contexts resolve through the portal. The existing
issue path reads its live edit descriptor and capability before generation;
the create path resolves repository label choices without entering the whole
draft path. Cancellation reaches the route, runtime, and drafter. Focused tests
cover schema bounds, one-turn behavior, sibling preservation, exact choices,
invalid/oversized output, auth and network classification, retries, and both
portal contexts.

```json
{
  "verdict": "approve",
  "findings": []
}
```
