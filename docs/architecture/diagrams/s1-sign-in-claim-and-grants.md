# S1 · Claim, sign-in and grants

Which actions identify the instance owner and which authorize later work?

```mermaid
sequenceDiagram
  actor Owner
  participant Portal
  participant Factory
  participant GitHub
  opt First claim only
    Owner->>Portal: Open setup with operator code or native setup
    Portal->>Factory: Establish setup claim
  end
  Portal->>Factory: Start sign-in
  Factory->>GitHub: Request device authorization
  Factory-->>Portal: Verification URL and user code
  Owner->>GitHub: Enter code and approve
  Factory->>GitHub: Poll and verify identity
  Portal->>Factory: Complete flow
  Factory-->>Portal: Owner session
  opt Connect a repository
    Owner->>Portal: Enter its URL
    Portal->>Factory: Separate device flow for that repository
    Factory->>GitHub: Verify access and obtain the repository grant
  end
  opt Copilot access
    Owner->>Portal: Link Copilot
    Portal->>Factory: Separate Copilot flow
    Factory->>GitHub: Obtain Copilot grant
  end
```

The operator code expires after ten minutes; it is not a GitHub device code.
The [flow routes](../../../src/server/slices/settings/routes.ts) and
[authorization service](../../../src/server/slices/settings/authorization.ts) distinguish
these flows. [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)
proposes a single owner grant.
