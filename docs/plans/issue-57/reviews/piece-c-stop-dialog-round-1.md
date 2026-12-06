# Piece c review

The modal's backward focus trap does not account for radio-group tab order.
Selecting Mark as draft or Close only and pressing Shift+Tab can move focus out
of the dialog. Verified with Chromium's native radio and modal navigation.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/runs/StopDialog.svelte",
      "line": 52,
      "summary": "Shift+Tab escapes the modal when a non-first disposition radio is selected.",
      "suggestion": "Trap focus using the radio group's actual tab stop rather than its first DOM input, and cover backward navigation after selecting each option."
    }
  ]
}
```
