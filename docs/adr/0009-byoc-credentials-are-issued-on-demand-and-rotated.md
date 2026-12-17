---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: []
amended_by: ["0015", "0017", "0022"]
---

# BYOC credentials are issued on demand and rotated when the work ends

> **Implementation scope.** The [token broker](../../src/server/slices/runners/token-broker.ts)
> serves requests for current leases. It coordinates refresh and rotation of the
> [runner Copilot grant](../architecture/diagrams/s7-pair-a-runner.md). Repository
> access uses the connection grant, with a `push_branch` reservation before a
> push. The broader rotation and parking policy below is proposed.

A BYOC session needs two GitHub credentials, and the factory keeps both:

- **a Copilot token,** which the Copilot runtime inside the session's container uses;
- **a repository token,** which the runner's git client uses on the host, to clone and push.

Both come from the instance's one GitHub App:

- **The Copilot token** comes from a **BYOC grant** dedicated to the runner, linked with one device approval when the runner is paired.
- **The repository token** comes from the requester's existing connection grant.

The runner asks for a token over the runner link, and only for a session whose lease it holds in a live run. The factory answers with the current access token and how long it has left, refreshing it first when fewer than 70 minutes remain. Refresh tokens never leave the factory, and the runner keeps tokens in memory only.

GitHub fixes these tokens' life at 8 hours, but refreshing one ends every copy of it. So the factory rotates a runner's BYOC grant, and any connection grant it lent to the runner, when:

- none of the runner's sessions is running any more;
- a run on that runner stops, while the runner's other sessions keep running;
- the runner is unpaired.

A refresh, for a rotation or because fewer than 70 minutes remain, ends the old token in every session that holds it. A runtime asks for a new token only when its own nears expiry. So after every refresh, the runner installs the new token in each running session, with the SDK's experimental `session.gitHubAuth.setCredentials`. A parked session gets it from its token provider when it resumes. If a proof shows that `setCredentials` doesn't work, refreshes wait until none of the runner's sessions is running.

MCP server secrets stay with the factory; see [ADR 0017](0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md).

## Why

- **One App** keeps the identity model the requester already has. Every write is the requester's, through grants of the same App ([ADR 0005](0005-how-the-parts-connect.md)). *(The requester's decision.)*
- **On demand plus rotation** gives short-lived tokens in practice. A token is useful only while its work runs, and refreshing ends every copy at once.
- **A grant per runner** means rotating it never disturbs the factory's GitHub-hosted runs, and unpairing one runner ends only its tokens.
- **The repository token never enters a container,** because the runner does all git work on the host.

## Considered options

- **A proxy that swaps placeholders for real tokens** outside the containers.
  - For: no real token inside a container.
  - Against: TLS interception, a certificate authority in every container, and a proof for every client.
  - Rejected as too complex for now.
- **A second GitHub App** only for Copilot, without repository permissions.
  - For: a leaked Copilot token couldn't touch repositories.
  - Against: another App, another approval and another identity path.
  - Rejected by the requester.
- **Tokens stored on the runner.**
  - Against: a stolen computer would keep working credentials.
  - Rejected.
- **Rotation about every hour during long runs.**
  - For: a shorter window.
  - Against: the runtime needs more than an hour left on every token, so this waits for a proof that sessions take a rotated token cleanly.
  - Deferred.

## Consequences

- **Residual risk.** An agent in the proposed session container could read its
  Copilot access token until the grant rotates. MCP credentials are not delivered.
- **Pairing asks for one device approval,** for the runner's BYOC grant.
- **The factory's token broker** checks the lease, the epoch and the run before every token, and refuses everything else.
- **Rotation is serialized per grant,** because a refresh token works only once.
- **Running sessions take a new token in place,** through an experimental SDK call, with a fallback that waits for running turns to end.
- **The runner asks for a repository token just before each clone or push,** and once more if a rotation ends it mid-operation.
- **A swapping proxy, a second App or hourly rotation** can be added later without changing the runner link.

```mermaid
flowchart LR
    V[(Vault<br/>refresh tokens)] --> B[Token broker<br/>in the factory]
    B -->|Copilot token, for a current lease| R[Runner<br/>memory only]
    B -->|repository token, for a current lease| R
    R -->|SDK token provider, and setCredentials after a refresh| C[Copilot runtime<br/>in the session container]
    R -->|git on the host| G[(Git remote)]
    B -.->|rotates when the work ends| V
```

See the [design](../superpowers/specs/2026-11-29-byoc-runner-design.md#tokens-and-rotation) and the [runner components](../architecture/diagrams/c3b-runner-components.md).

## Amendments

Proposed with Waves 2 and 3. They take effect when the ADRs they cite are accepted.

- 2026-11-29, proposed with [ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md): On Azure DevOps the repository credential is a Microsoft Entra access token from the owner's grant for that organization, which the factory issues before each clone and each push for a live lease, after checking the lease, the epoch and the run. The runner keeps it in memory and uses it only on the host, never in a container. It can't be revoked before it expires, after about an hour, which ADR 0015 records as an accepted risk (proposed).
- 2026-11-29, proposed with [ADR 0017](0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md): MCP server secrets no longer travel to a runner or enter a container, which removes that part of this record's accepted risk. MCP authorization is per run: the factory MCP gateway allows only the tools in the run's pinned loadout allowlist.
- 2026-11-29, proposed with [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md): On GitHub the runner's repository token comes from its own BYOC grant, not the owner's connection grant, so nothing of the factory host is lent to a runner and a rotation touches only that runner.
- 2026-11-29, following [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) (accepted): "requester" in this record means the owner.
