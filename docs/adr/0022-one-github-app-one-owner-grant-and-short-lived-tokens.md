---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: ["0005 point 3", "0005 point 5", "0009"]
amended_by: []
---

# The factory uses one GitHub App, one owner grant from sign-in, and short-lived tokens

> **Proposal.** [Sign-in, repository access and Copilot](../architecture/diagrams/s1-sign-in-claim-and-grants.md)
> still require separate approvals. A [runner grant](../architecture/diagrams/s7-pair-a-runner.md)
> authorizes Copilot on that runner, not Git operations.

Signing in with GitHub, through the device flow of the factory's one GitHub App, creates the **owner grant**: one token chain for sign-in, connections and Copilot, so one approval gives the factory all it does on its own host. Each runner keeps its BYOC grant, now for its git on GitHub too, and each Azure DevOps organization its organization grant. Tokens live only in the vault, are refreshed before they expire, and are revoked by rotating them away, since the factory holds no client secret. Portal sessions are not grants: when one ends, runs keep going.

## Context

- `main` (d690a20) keeps three device-flow grants of one account in `delegated_grants` (`portal`, `repository`, `copilot`), so the owner approves three times. Its management mode works on github.com only; the legacy mode, with an OAuth app and a client secret per purpose, is the only way to `<tenant>.ghe.com` and Azure DevOps.
- On 29 November 2026 the owner settled that signing in with GitHub gives the factory Copilot, and one owner holds every grant ([ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md)).
- Platform facts, checked 29 November 2026 (sources in the design): GitHub user tokens last 8 hours and refresh tokens 6 months; a refresh ends the old pair; device-flow tokens refresh without the client secret, but the revoke API needs it; every user token of an App has the same reach and shares the user's 5,000 requests per hour. Entra access tokens last 60 to 90 minutes and can't be revoked, but Azure DevOps may reject one early (continuous access evaluation).
- [ADR 0009](0009-byoc-credentials-are-issued-on-demand-and-rotated.md) (proposed) lends runners the factory's grant for connections and rotates it when their work ends. [ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md) leaves Entra's fallback flow to this record; ADR 0011 leaves it the legacy mode.

## Decision

Tags: _[settled]_ decided by the owner on 29 November 2026 · _[default]_ a default the owner accepted on 29 November 2026 · _[proposed]_ new here, open for the owner's decision.

The [identity and tokens design](../superpowers/specs/2026-11-29-identity-and-tokens-design.md) holds the detail: records, flows, margins, and the call and custody tables.

### Grants

1. A factory MUST have one owner, and sign-in by any other GitHub account MUST be refused (ADR 0011 rule 1). _[settled]_
2. The factory MUST act on GitHub only with user access tokens of its one GitHub App, obtained through the device flow, never with personal access tokens, installation tokens, ambient CLI credentials or another account's grant. _[proposed]_
3. Signing in with GitHub MUST give the factory access to the Copilot SDK under the owner's Copilot entitlement. _[settled]_
4. There MUST be three kinds of grant: the **owner grant**, for the purposes `sign_in`, `connection` and `copilot`; one **BYOC grant** per runner, purpose `runner` (ADR 0009); one **organization grant** per Azure DevOps organization, purpose `entra_organization` (ADR 0015). _[proposed]_
5. The device flow that claims the factory MUST create the owner grant, and the factory checks Copilot with it at once. Each later sign-in MUST renew it: the new chain becomes the owner grant, and the old one is retired. _[proposed]_
6. Every GitHub grant MUST belong to the owner's account on the owner's host (github.com or one `<tenant>.ghe.com`). Another account or host MUST fail with `409 OWNER_MISMATCH`, its token discarded unused; a second account needs a second factory. _[proposed]_
7. The factory's own GitHub calls, the agent tasks API included, and the Copilot runtimes on the factory host MUST use the owner grant. A runner's sessions and its git on GitHub MUST use its BYOC grant, so no grant is lent across hosts. Azure DevOps calls and git use the organization grant. _[proposed]_

### Tokens

8. Tokens MUST be stored only in the vault, and MUST NOT appear in logs or events (ADR 0004, ADR 0005). _[settled]_
9. Tokens MUST also stay out of `factory.sqlite`, DTOs, URLs, process arguments and files; refresh tokens MUST NOT leave the factory server process. _[proposed]_
10. The factory MUST refresh a grant before its access token expires, one refresh in flight per grant, and MUST store the rotated pair in place in one vault transaction before anyone uses it. Margins: 70 minutes before a GitHub token goes to a Copilot runtime, 10 minutes for the factory's own calls, and at once after a 401 or a claims challenge. _[proposed]_
11. The GitHub App MUST keep its user tokens expiring; a grant without a refresh token MUST be refused. _[proposed]_
12. A GitHub refresh ends the old access token, so the factory MUST give the new one to holders that can take it (ADR 0009's `token.rotated`), and MUST NOT refresh while a task session holds the token unless fewer than 10 minutes remain; a task session starts with at least 3 hours left. _[proposed]_
13. A refresh the platform refuses MUST mark the grant `needs_renewal`: runs that need it go to `needs_auth` with `GRANT_EXPIRED`, each with its own `grant_renewal`, and one factory-scoped `grant_renewal` Needs you item opens per grant, listing them. Renewal with the same account resumes them. _[proposed]_
14. The owner MUST be able to revoke any grant in Settings, even while runs use it; those runs go to `needs_auth` with `GRANT_REVOKED`. On GitHub the factory refreshes once and discards the answer, ending every copy of the tokens, then deletes the vault entry; on Entra it deletes the refresh token, and issued access tokens live until they expire. Unpairing a runner revokes its BYOC grant. _[proposed]_
15. The owner grant's tokens MUST NOT leave the factory host except to GitHub and the Copilot service, and a session container MUST get only its runner's Copilot token (ADR 0009's accepted risk). The design's custody table, which ADR 0023 links, lists every holder. _[proposed]_

### Sessions, setup and the legacy mode

16. A portal session MUST stay `main`'s opaque `factory_session` cookie, with `Origin` and `X-CSRF-Token` checked on unsafe calls, and MUST end after 3 days idle or 14 days in all. Its streams close and its pending device flows are cancelled; runs keep going under their grants. _[proposed]_
17. The claim (a 10-minute setup code on hosted, the supervisor's channel on desktop, then the device flow) and the App rebind MUST work as on `main`; a rebind leaves every GitHub grant to renew. An owner change (ADR 0011 rule 3) MUST first delete the previous owner's grants, vault entries and runner pairings. _[proposed]_
18. The legacy identity mode MUST be removed before the first run-model pull request merges, by the pull request that brings `<tenant>.ghe.com` to the device flow. If spike I4 fails, `<tenant>.ghe.com` leaves the supported platforms instead. _[proposed]_
19. Organization grants MUST use Entra's device flow. Authorization code with PKCE stays the fallback, built only if spike CN2 finds tenants that refuse the device flow, and only where it needs no client secret. _[proposed]_

## Considered options

- **Three GitHub grants, as on `main`.** Separate rotation and revocation, but three approvals, a sign-in that doesn't give Copilot, and the same reach and rate limit as one grant. Not chosen.
- **One owner grant that runners borrow for git (ADR 0009 as written).** Each rotation at the end of a runner's work would end the tokens of local sessions on the factory host. Not chosen.
- **One owner grant on the factory host, and each runner on its own BYOC grant.** Chosen.
- **OAuth web flow with a client secret.** It unlocks the revoke API, but each instance would keep the App's long-lived secret beside the vault, and `main`'s research found the web flow "Not secretless". Rotation already ends leaked copies. Rejected; revisit if spike I2 finds that GitHub caps live tokens.
- **Installation tokens for repository writes.** Writes would be the App's, not the owner's (ADR 0011), the agent tasks API takes user tokens only, and the factory would hold the App's private key. Rejected.
- **Keeping the legacy mode.** Two identity paths double what is built and tested, and ADR 0011 rule 4 needs every capability in every mode. Rejected.
- **Discarding a later sign-in's token while the owner grant works.** Simpler, but the owner grant only ages, and a fresh chain needs a revocation. Not chosen.

## Consequences

- **Good:** one approval sets up sign-in, connections and Copilot, and GitHub-managed needs no second grant for the agent tasks API.
- **Good:** each grant stays on one host, so a rotation never ends another host's tokens, and a leaked GitHub token dies at the next rotation without a client secret.
- **Cost:** runners push on GitHub with their BYOC grant (ADR 0009 changes); `copilot_defaults`, the Copilot account choice and `COPILOT_REPO_IDENTITY_MISMATCH` go. A vault restored from a backup holds GitHub refresh tokens rotated since, so those grants need renewal.
- **Risk:** every sign-in leaves a token chain that only the owner can end at GitHub, under Authorized GitHub Apps, which ends them all; spike I2 checks whether GitHub caps them. Device-code phishing against a hosted portal (ADR 0023).
- **Follow-ups:** the design, S1 and S12, glossary rows, amendment entries on ADRs 0005 and 0009 (Wave 3); the migrations the design lists, one per owning module (ADR 0021); spikes I1 to I6; removing the legacy mode before ADR 0018's first pull request.

## Diagrams

- [S1 · Sign in, claim and grants](../architecture/diagrams/s1-sign-in-claim-and-grants.md) · [S12 · Token lifecycle](../architecture/diagrams/s12-token-lifecycle.md) · [S7 · Pair a runner](../architecture/diagrams/s7-pair-a-runner.md)

## References

- [Identity and tokens design](../superpowers/specs/2026-11-29-identity-and-tokens-design.md), with the platform facts and their sources, checked 29 November 2026 · [Connectors and Azure DevOps design](../superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md) · [BYOC runner design](../superpowers/specs/2026-11-29-byoc-runner-design.md#tokens-and-rotation) · [Glossary](../../GLOSSARY.md)
- [ADR 0004](0004-storage-embedded-sqlite-and-a-separate-vault.md) · [ADR 0005](0005-how-the-parts-connect.md) · [ADR 0013](0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) · [ADR 0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) · [ADR 0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) · [ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
