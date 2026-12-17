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
  opt Repository access
    Owner->>Portal: Authorize repositories
    Portal->>Factory: Separate repository flow
    Factory->>GitHub: Obtain repository grant
  end
  opt Copilot access
    Owner->>Portal: Link Copilot
    Portal->>Factory: Separate Copilot flow
    Factory->>GitHub: Obtain Copilot grant
  end
```

The operator code expires after ten minutes; it is not a GitHub device code.
The [managed routes](../../../src/server/core/composition/management-routes.ts) and
[authorization service](../../../src/server/slices/settings/authorization.ts) distinguish
these flows. [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)
proposes a single owner grant. [Runner authorization](s7-pair-a-runner.md) remains separate.
