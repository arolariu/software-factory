# Generation service piece review

The piece has the right server-only, unpersisted structure: the route applies CSRF and owner checks, the prompt is isolated, generated text goes through `parseSkill`, and the tests cover the main happy and validation paths. The prompt, schema, no-write boundary, and temporary runtime lifecycle are otherwise well aligned with the approved plan.

Three acceptance-check gaps require changes:

- The route observes the incoming message's `close` event, not the outgoing response connection. A normal completed request body can emit that event before generation starts, while a later browser disconnect is not represented by `request.raw.aborted`; in-flight generation can therefore continue despite cancellation.
- The turn reader recognizes normal assistant events only. Terminal SDK session errors after `send()` has admitted the turn are ignored, so auth, quota, and model failures can sit until the deadline and be mislabeled as a temporary timeout instead of a friendly provider/precondition error.
- The 65-second signal is created after default-account token resolution. Cancellation or a stalled credential refresh before `token()` returns is neither bounded nor cancellable by this generation operation.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/http/capability-routes.ts",
      "line": 94,
      "summary": "The generation route does not reliably propagate a browser abort because it listens for the incoming request's close event and checks request.raw.aborted, which does not represent a later response-side disconnect.",
      "suggestion": "Observe the response/socket closure, abort on a premature connection close, and distinguish it from a normally completed response. Add an integration test that disconnects while generation is pending and verifies the generator signal aborts."
    },
    {
      "severity": "medium",
      "path": "src/server/capabilities/skill-generation.ts",
      "line": 51,
      "summary": "The turn reader ignores asynchronous terminal SDK error events after send() admits the request, so quota, auth, and model failures can time out as TEMPORARILY_UNAVAILABLE instead of receiving the intended provider or precondition problem.",
      "suggestion": "Handle the SDK's terminal error event or a documented completion primitive, normalize recognized precondition/quota errors safely, and add mocked tests proving those failures do not wait for the deadline."
    },
    {
      "severity": "medium",
      "path": "src/server/capabilities/skill-generation.ts",
      "line": 84,
      "summary": "The timeout and caller cancellation signal are established after await token(requester), leaving default-account token resolution unbounded and uncancellable.",
      "suggestion": "Create the combined signal before token acquisition and race or propagate it through credential resolution. Add a test with a stalled token reader that verifies cancellation and timeout."
    }
  ]
}
```
