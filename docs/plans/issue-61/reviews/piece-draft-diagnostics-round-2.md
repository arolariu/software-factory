The short-response diagnostic gap from round one is fixed. Available sanitized output is now included even when empty or shorter than the excerpt limit; longer output remains bounded. The route preserves its success payload and auth/CSRF checks, maps classified failures to stable draft problem codes, and does not expose diagnostics in API responses. No remaining acceptance gaps found.

```json
{
  "verdict": "approve",
  "findings": []
}
```
