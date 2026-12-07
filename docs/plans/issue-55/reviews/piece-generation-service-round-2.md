# Generation service piece review, round 2

The generation-service piece now meets its approved scope and acceptance checks. The route enforces CSRF and instance ownership, descriptions are bounded, the prompt is isolated and fenced, generated Markdown is cleaned and validated with `parseSkill`, and generation does not call a persistence port. Cancellation is propagated from the response connection through credential resolution and the SDK lifecycle; terminal SDK errors are classified without exposing provider text.

Mocked tests cover prompt construction, success, malformed and parser-invalid output, provider/auth/quota errors, timeout, cancellation, cleanup, and a real HTTP response disconnect. The changes stay within the server/API scope and do not add UI or modify the skill store.

```json
{
  "verdict": "approve",
  "findings": []
}
```
