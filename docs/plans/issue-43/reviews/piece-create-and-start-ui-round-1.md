# Review: Add create and start actions and dialog

The UI reuses the existing create endpoint, run-options data, launch helper and inline notice patterns, and the custom dialog and focused browser tests cover the requested model, instructions, cancellation and busy states. The create-then-start flow needs two corrections before it satisfies the retry guarantees.

## Findings

First, a newly created issue remains expanded while its chained run start is pending or retryable. Because the detail panel renders the ordinary `RunLaunch` control for every issue with `run: null`, the owner can bypass the retained custom/default request and start with a fresh request id and different options.

Second, the chained flow accepts any successful start response without validating the run receipt. An incomplete or malformed receipt clears retry state and can mark or navigate to an invalid run, unlike the established launcher.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 479,
      "summary": "The normal RunLaunch control remains available on a created issue while its chained start is pending or retryable, bypassing the stable request id and selected options.",
      "suggestion": "Suppress RunLaunch for the issue represented by pendingRun and expose only the retained retry action until the original start is confirmed or abandoned."
    },
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 111,
      "summary": "A successful HTTP response is treated as a confirmed run start without checking its state or validating the run id.",
      "suggestion": "Require state planning and a valid opaque run id, matching RunLaunch, before clearing pendingRun; otherwise keep the exact payload retryable."
    }
  ]
}
```
