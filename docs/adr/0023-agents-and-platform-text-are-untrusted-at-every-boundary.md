---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: []
amended_by: ["0031", "0034", "0046"]
---

# Agents and platform text are untrusted at every boundary

> **Target controls, not a certification.** The [implementation boundaries](../architecture/diagrams/t1-trust-boundaries-and-data-flows.md)
> include factory-managed shell tools without an OS sandbox. See [ADR 0031](0031-vendor-neutral-opentelemetry-with-unified-console-sink.md)
> for the diagnostic pipeline and [ADR 0030](0030-factory-managed-local-sdk-orchestrator.md) for local execution.

Treat platform, repository, agent and library content as untrusted data. Fence inputs, validate outputs, neutralize platform writes and keep credentials out of the session workspace. The threat model describes each boundary, its controls and its remaining risks.

## Context

- One owner's tokens do all the work, so a compromised factory exposes that owner's access; [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) leaves that weight to the vault, short-lived tokens and the trust boundaries.
- Agents read text from people who aren't the owner. PR #17 fenced issue text as data and never acted on others' comments; PR #22's rulings R18, R19, R32 and R35 make `@` mentions, `<!--` and `&` references inert in what the factory posts, except its own `@copilot ` prefix.
- [ADR 0037](0037-two-execution-runtimes.md) separates owner libraries from execution. Factory-managed turns use only bundled phase packages.
- Workspace shell commands run as the factory OS user. File guards and post-turn checks do not make the host a sandbox (ADR 0030).
- `main` (d690a20) guards the portal with an opaque cookie and `Origin` and `X-CSRF-Token` checks, and the desktop sidecar with a channel token; [ADR 0002](0002-frontend-svelte-static-app-on-the-factory-origin.md) sanitizes Markdown.
- The [MCP listing client](../../src/server/slices/mcp-servers/listing.ts) negotiates a supported revision before requesting tool definitions. A listing can expose confirmed header values to the approved destination.

## Decision

Tags: _[settled]_ decided by the owner on 29 November 2026 · _[default]_ a default the owner accepted on 29 November 2026 · _[proposed]_ new here, open for the owner's decision.

### Settled

1. Every external write MUST start from owner intent. A run acts only within its limits; a portal merge requires explicit confirmation of the reviewed head (ADR 0026). _[settled]_
2. The factory MUST keep owner customizations out of both runtimes ([ADR 0037](0037-two-execution-runtimes.md), rule 4). Confirmed MCP secrets may be used only for owner-requested discovery at their approved destination. _[settled]_

### Zones and untrusted inputs

3. Components MUST reach only the destinations in the threat model's zone table. Any pull request adding a flow across a boundary MUST update that table and T1. _[proposed]_
4. Platform text, agent output, MCP tool descriptions and results, plugin and skill content, and repository content MUST be handled as untrusted data, never as instructions to the factory. _[proposed]_
5. Factory-managed sessions MUST ignore a repository's own MCP servers, hooks and custom agents; repository instructions MAY apply, below the factory's own. _[proposed]_
6. Untrusted text MUST reach an agent only inside a fence labelled with its source, whose marker is chosen per prompt. Comments by anyone but the owner MUST NOT reach an agent through the factory. _[proposed]_
7. The factory MUST act on agent output only through schema-checked structures, inside the run's binding: no agent text picks an effect's repository, branch, work item or URL, and a reference an agent or a platform reports MUST be verified before use (PR #22's R33). _[proposed]_

### Text the factory writes

8. Every text field the factory writes to a platform MUST pass one idempotent neutralizer in the connector, whoever wrote it: each `@` broken with a zero-width space; `<!--`, raw HTML and `&` character references made inert; the field bounded, with a visible note when cut. Identifiers made from platform text MUST keep only `a-z`, `0-9` and `-`. _[proposed]_
9. The connector MUST then add only two live parts: its reconciliation marker, the only HTML comment the factory writes ([ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md)), and the leading `@copilot ` of a GitHub-managed pass comment ([ADR 0012](0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md)). No mention stays live on Azure DevOps. _[proposed]_

### Custody and reach

10. Tokens and secrets MUST be held only by the holders in [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) rule 15: the vault; the server process, for one call; a Copilot runtime child, over stdio; git, through a one-shot credential helper; and the MCP discovery client, which holds only the confirmed headers for the chosen server. They MUST NOT appear in events, change notices, poll cursors, logs, prompts, transcripts, DTOs, URLs, process arguments or files outside the vault, and a token MUST NOT leave the factory host except to its own platform and, for the owner grant, the Copilot service. _[proposed]_
11. Outbound calls MUST use the appropriate connector or guarded transport. MCP discovery MUST use public HTTPS and MUST NOT follow redirects. _[proposed]_

### Code on the factory host

12. The factory MUST NOT execute commands from a saved MCP definition or scripts from an owner library. _[proposed]_
13. Listing MCP tools MUST require owner intent, enforce time, page and response limits and reject unsupported protocol versions. _[proposed]_
14. The factory-managed and drafting runtime children MUST receive the Copilot token over stdio, a minimal environment and their own directories. Shell commands run under the host account, so the owner MUST use trusted repository toolchains. _[proposed]_
15. Every loopback listener MUST check the host and authenticate callers beyond its public routes: the portal by its session cookie, the desktop sidecar by the supervisor's channel token and the desktop app's proxy by its window's proof cookie. _[proposed]_

### The portal

16. The portal MUST be a static app served from the factory's own origin, and it MUST sanitize Markdown before rendering it (ADR 0002). _[settled]_
17. Every route MUST say who may call it. The server MUST check that before it reads the body, and again before a change once the body is there. Unsafe calls MUST carry the `factory_session` cookie, a matching `Origin` and an `X-CSRF-Token`, as on `main`. Pages MUST carry a Content Security Policy that allows only the factory's origin and no framing (header in the threat model). Its exceptions are the portal's own start script, by its fingerprint, inline styles, `data:` and `blob:` images, and GitHub's profile pictures. A sign-in's device code MUST show only in the session that started it and expire within 15 minutes, its starts MUST be rate-limited, and the address the owner enters it at MUST be the platform's fixed one, so that a code someone else started is hard to get approved ([ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md), threat B6.11). _[proposed]_

### Accepted risks

18. The owner reviews the [risk register](../architecture/threat-model.md#accepted-risks): token expiry on Azure DevOps, CI access to secrets, local shell access, Copilot cloud agent reads and injected text steering an agent within its reach. _[proposed]_

## Considered options

- **Letting agents read platform comments from anyone.** Rejected: on a public repository anyone with an account could steer a run.
- **Running commands during import.** Rejected: importing a definition is not authority to run third-party code on the factory host.
- **One list of public addresses, checked in one place.** Rejected: a typing mistake in the list opens a route, and the route's own code no longer says who may call it.
- **A check in every handler, with a test that looks for a missing one.** Rejected: the server would still read a stranger's body first.
- **Neutralizing agent text only.** The owner's mentions would stay live. Not chosen: owner text often quotes platform text, and one rule in one place is simpler to test.

## Consequences

- **Good:** storing definitions is independent of permission to run code. Tool discovery does not invoke tools.
- **Cost:** the owner's own mentions are broken when published, and outside images in platform text show as links.
- **Risk:** a local build runs as the factory OS user. Keep untrusted repositories away from factory-managed execution.
- **Follow-ups:** verify neutralization and keep the privacy canaries and connector tests current.

## Diagrams

[T1 · Trust boundaries and data flows](../architecture/diagrams/t1-trust-boundaries-and-data-flows.md)

## Amendments

- 2026-12-14, proposed [ADR 0031](0031-vendor-neutral-opentelemetry-with-unified-console-sink.md)
  adds telemetry sanitization.
- 2026-12-17, proposed [ADR 0034](0034-classic-git-local-repositories.md) adds Classic Git.
- 2026-12-24, implementation note on rule 8: the
  [neutralizer](../../src/server/core/security/text-neutralizer.ts) is shared code outside the
  connectors. It handles `@`, `&` references and `<!--`, not other raw HTML.
- 2026-12-25: the identity design is retired. Rule 10 now names the token holders itself, and
  rule 17 states the device-code controls that design listed under risks.
- 2026-12-30, proposed [ADR 0046](0046-verify-release-pinned-index-packs.md)
  specifies the guarded transport under rules 3 and 11 for owner-approved,
  credential-free grammar and rule downloads. Neither host supplies the catalog.

## References

- [Threat model](../architecture/threat-model.md) · [Glossary](../../GLOSSARY.md) · ADRs [0004](0004-storage-embedded-sqlite-and-a-separate-vault.md) · [0014](0014-work-items-are-drafted-offline-and-published-through-the-connector.md) · [0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)
- PR #22, rulings R16, R18, R19, R32, R33 and R35: https://github.com/arolariu/software-factory/pull/22
- Checked 29 November 2026: [MCP changelog, revision 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/changelog) · [Azure DevOps and Conditional Access](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/conditional-access-policies)
