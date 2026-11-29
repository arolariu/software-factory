# S1 · Sign in, claim and grants

**Question it answers:** how does the owner claim a factory and sign in, and which grants do that sign-in and a first connection create, on GitHub and on Azure DevOps?

```mermaid
sequenceDiagram
  autonumber
  actor Operator as Operator
  actor Owner as Owner
  participant Supervisor as Desktop supervisor
  participant Portal as Portal
  participant Identity as Factory server<br/>identity module
  participant Vault as Vault
  participant GitHub as GitHub<br/>device flow and API
  participant Runtime as Copilot runtime child
  participant Entra as Microsoft Entra

  alt Hosted, first claim
    Operator->>Identity: setup-code, a CLI in the container
    Identity-->>Operator: Setup code, valid 10 minutes
    Owner->>Portal: Enter the code at /setup
    Portal->>Identity: POST /api/setup/pair
    Identity->>Identity: Check the digest once, hold a claim for this portal session
  else Desktop, first claim
    Supervisor->>Identity: Authorize the claim on the private channel
  else Owner already bound, a later sign-in
    Owner->>Portal: Sign in with GitHub
  end
  Portal->>Identity: POST /api/authorization/flows, sign_in
  Identity->>GitHub: Device authorization request, the App's client ID
  GitHub-->>Identity: Device code, user code, interval
  Identity-->>Portal: User code, verification address, expiry
  Owner->>GitHub: Enter the code and approve the App
  loop Every interval until approved, declined or 15 minutes pass
    Identity->>GitHub: Poll with the device code
  end
  GitHub-->>Identity: Access token, 8 hours, and refresh token, 6 months
  Identity->>GitHub: Read the account, host and immutable id
  alt Another account or another host
    Identity->>Identity: Discard the tokens unused
    Identity-->>Portal: 409 OWNER_MISMATCH
  else First claim
    Identity->>Identity: Bind the owner, host, immutable id and App registration
    Identity->>Vault: Store the owner grant, one transaction
  else The owner signs in again
    Identity->>Vault: Store the new chain as the owner grant
    Identity->>Identity: Retire the previous chain
  end
  Identity-->>Portal: New portal session, cookie and CSRF token
  Identity->>Runtime: Copilot check with the owner grant's token, over stdio
  Runtime-->>Identity: Token login, models and quota
  Note over Identity,Runtime: Sign-in gives Copilot, with no second approval.<br/>No token login gives COPILOT_REAUTH_REQUIRED, no Copilot gives COPILOT_ENTITLEMENT_MISSING
  alt Connect a GitHub repository
    Owner->>Portal: Connect a repository on the owner's host
    Portal->>Identity: POST /api/authorization/flows, connect
    Identity->>GitHub: List the App's installations with the owner grant
    GitHub-->>Identity: An installation covers the repository
    Identity-->>Portal: Connected with no device flow, the first sync starts
  else Connect an Azure DevOps repository, ADR 0015
    Owner->>Portal: Connect a repository on dev.azure.com
    Portal->>Identity: POST /api/authorization/flows, connect
    Identity->>Entra: Device authorization, the owner's Entra client ID
    Entra-->>Identity: User code and verification address
    Owner->>Entra: Sign in with the account that reaches the organization
    Identity->>Entra: Poll until approved
    Entra-->>Identity: Access token, 60 to 90 minutes, and refresh token, 90 days
    Identity->>Vault: Store the organization grant
    Identity-->>Portal: Connected, the first sync starts
  end
```

## Notes

- **One approval.** The claim's device flow creates the owner grant, which serves the purposes `sign_in`, `connection` and `copilot`. `main` asks for three approvals (sign-in, repository, Copilot); [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) (proposed) makes it one.
- **Later sign-ins** renew the owner grant: the new chain becomes the owner grant, and the old one is retired, rotated away once no local session holds its token. If the old one needed renewal, it is deleted at once.
- **Refusals before the grant.** GitHub answering `device_flow_disabled`, or tokens arriving without a refresh token, fail the flow with `DEVICE_FLOW_DISABLED` or `TOKEN_EXPIRY_OFF` (proposed). Setup-code tries and flow starts are rate-limited, as on `main`.
- **Desktop.** The supervisor's private channel stands in for the setup code; it is designed but not wired on `main` (spike I6). Local development (`npm start`) claims as hosted.
- **Connecting on GitHub** needs no device flow: the owner grant and an installation of the App that covers the repository suffice. A missing installation is `PERMISSION_MISSING`; a URL on another host is `REPOSITORY_URL_UNSUPPORTED`.
- **Azure DevOps.** One organization grant per organization, with a fixed Entra identity: another identity there is `CONNECTION_ACCOUNT_CONFLICT` (ADR 0015). The device flow is the only Entra flow unless spike CN2 finds tenants that refuse it.
- **Not drawn:** a runner's BYOC grant, approved at pairing ([S7](s7-pair-a-runner.md)); the App rebind and the owner change, both operator procedures; token refresh and revocation ([S12](s12-token-lifecycle.md)).
- **Device-code phishing:** anyone who reaches a hosted portal can start step 1 of a later sign-in and ask the owner to approve the code; [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) and the [threat model](../threat-model.md) cover it.
- Proposed names: the `sign_in` and `connect` intents keep `main`'s routes; `OWNER_MISMATCH`, `COPILOT_ENTITLEMENT_MISSING`, `DEVICE_FLOW_DISABLED` and `TOKEN_EXPIRY_OFF` are new.

## Sources

[ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) · [Identity and tokens design](../../superpowers/specs/2026-11-29-identity-and-tokens-design.md) · [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) · [ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) · [Connectors and Azure DevOps design](../../superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md) · [Glossary](../../../GLOSSARY.md)
