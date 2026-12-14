# S12 · Token lifecycle

> **Proposed.** For the separate grants in the current portal, see [S1](s1-sign-in-claim-and-grants.md) and [S7](s7-pair-a-runner.md).

**Question it answers:** how are tokens issued, used, refreshed, rotated and revoked for the factory, runners and sessions, and what happens when a refresh fails?

```mermaid
sequenceDiagram
  autonumber
  actor Owner as Owner
  participant Portal as Portal
  participant Caller as Factory module<br/>connector, adapter or poller
  participant Identity as Token service<br/>identity module
  participant Vault as Vault
  participant Local as Copilot runtime child<br/>task or drafting session
  participant Runner as Runner<br/>memory only
  participant Container as Session container
  participant GitHub as GitHub
  participant Entra as Microsoft Entra

  Caller->>Identity: Token for connection, held by one call
  Identity->>Vault: Read and decrypt the owner grant's entry
  Vault-->>Identity: Access token and its deadlines
  Identity-->>Caller: Access token, in memory for this call
  Caller->>GitHub: API call or one git command, as the owner
  Identity->>Local: Owner grant's token over stdio, 70 minutes or more left
  Note over Identity,Local: A task session starts with 3 hours or more left,<br/>so no refresh falls due while it runs
  critical Refresh under 10 minutes left or after a 401, one in flight per grant
    Identity->>GitHub: Refresh with the refresh token, no client secret
    GitHub-->>Identity: New access and refresh tokens
    Identity->>Vault: Replace the entry in place, one transaction
    Note over Identity,GitHub: The old access and refresh tokens stop working everywhere
  option GitHub refuses the refresh token
    Identity->>Identity: Grant needs_renewal
    Identity-->>Portal: One grant_renewal item for the grant, listing its waiting runs.<br/>Each waits in needs_auth with GRANT_EXPIRED and its own grant_renewal
    Owner->>Portal: Sign in again with the same account
    Portal->>Identity: Device flow, a new chain
    Identity->>Vault: Store the renewed grant, retire the old one
    Identity-->>Portal: The grant's item resolves, and the runs return to their resume state
  end
  alt A runner's BYOC grant, ADR 0009
    Runner->>Identity: token.get for a live lease
    Identity->>Identity: Check lease, epoch and run, refresh first under 70 minutes
    Identity-->>Runner: Access token and its expiry
    Runner->>Container: Copilot token for the session
    Runner->>GitHub: Clone or push on the host with the same grant
    Note over Identity,Runner: When the runner's work ends the grant rotates,<br/>and token.rotated reaches any running session
  else An organization grant, ADR 0015
    Runner->>Identity: token.get for a clone or a push
    Identity->>Entra: Refresh for a fresh Azure DevOps token
    Entra-->>Identity: Access token, 60 to 90 minutes
    Identity-->>Runner: Access token, host only, never in a container
    Note over Entra: Old tokens stay valid until they expire.<br/>Azure DevOps may reject one early with a claims challenge
  end
  Owner->>Portal: Revoke a grant in Settings
  Portal->>Identity: DELETE the grant
  Identity->>Identity: Mark it revoked and stop issuing
  alt GitHub grant
    Identity->>GitHub: Refresh once and discard the answer
    Note over GitHub: Every copy of the old tokens stops working.<br/>The revoke API needs the App's client secret, which the factory doesn't hold
  else Organization grant
    Note over Identity,Entra: Nothing to call. Issued tokens live until they expire, 90 minutes at most
  end
  Identity->>Vault: Delete the entry
  Identity-->>Portal: Runs that need it wait in needs_auth with GRANT_REVOKED,<br/>each with its own grant_renewal. An open item for the grant closes
```

## Notes

- **Margins** (proposed): a GitHub token handed to a Copilot runtime has at least 70 minutes left (the BYOC design's rule); a task session starts with at least 3 hours; the factory's own calls and git refresh below 10 minutes. The token service picks the margin from the holder a caller names.
- **Holders on the factory host.** Until spike I3 shows that a running SDK 1.0.34 session can take a new token, the factory doesn't refresh the owner grant while a task session holds it, unless fewer than 10 minutes remain; idle drafting sessions close first and resume from their stored conversation.
- **Store first.** The rotated pair is written to the vault, in place, the moment GitHub answers. A crash in between loses the pair, and the grant goes to `needs_renewal`.
- **BYOC.** The runner's grant serves both its sessions' Copilot calls and its git on GitHub, so no owner-grant token ever reaches a runner or a container. ADR 0009 rotates it when none of the runner's sessions is running, when a run on it stops, and when it is unpaired; [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) proposes this change to ADR 0009, which lent runners the factory's own grant for git.
- **Retire** (not drawn): after a renewal, the old chain is refreshed once and discarded when no local session or check holds its token. A restart finishes pending retirements and revocations first.
- **Revoking the owner grant** also ends every portal session. Unpairing a runner revokes its BYOC grant the same way and sends `runner.unpaired`. GitHub keeps listing the App under "Authorized GitHub Apps"; revoking it there ends every grant at once (assumption, spike I2).
- **Keep-alive** (not drawn): an idle grant is refreshed when its refresh token has 30 days left.
- Every issuance outside the server process is recorded in `credential_issuances`, never with the token. Proposed names: `needs_renewal`, `GRANT_EXPIRED`, `GRANT_REVOKED`, `DELETE /api/grants/{id}`.

## Sources

[ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) · [Identity and tokens design](../../superpowers/specs/2026-11-29-identity-and-tokens-design.md) · [ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md) · [ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) · [BYOC runner design](../../superpowers/specs/2026-11-29-byoc-runner-design.md#tokens-and-rotation) · [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) · [Glossary](../../../GLOSSARY.md)
