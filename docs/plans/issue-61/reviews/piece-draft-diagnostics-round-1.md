The route preserves the existing successful payload and authorization/CSRF checks, maps classified failures to stable draft problem codes, and keeps diagnostic details out of API responses. One acceptance gap remains:

- `src/server/http/routes.ts:95` only sets `responseExcerpt` when the sanitized response exceeds 160 characters. Short malformed responses are omitted entirely, leaving no response context for common invalid-output failures. Include the sanitized response whenever available, truncating only when it exceeds the bound.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/http/routes.ts",
      "line": 95,
      "summary": "Short failed model responses are omitted from diagnostics because responseExcerpt is only assigned when the sanitized response exceeds 160 characters. This loses the bounded response context for short malformed-output failures.",
      "suggestion": "Include the sanitized response excerpt whenever a response is available, truncating it only when it exceeds the configured limit."
    }
  ]
}
```
