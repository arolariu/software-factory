# Piece review: `return-created-description`

The implementation meets the piece's scoped contract. `issueCreated` now requires a shared body-text description without changing `issueRow`, issue snapshots, or the normal issue-detail shape. The create service returns GitHub's created body when present, falls back only when the provider omits the field, preserves the existing neutralization before the write, and represents a bodyless creation with empty Markdown content.

The focused schema, route, and service tests cover a provider body, a provider response that omits the body, a creation without a description, and the existing neutralized-write behavior. No acceptance-check failure was found.

```json
{
  "verdict": "approve",
  "findings": []
}
```
