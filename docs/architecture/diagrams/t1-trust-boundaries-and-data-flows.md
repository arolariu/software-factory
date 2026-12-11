# T1 · Trust boundaries and data flows

**Question it answers:** where are the trust boundaries, and which data and tokens cross each one?

```mermaid
flowchart TB
  owner["Owner<br/>[Person]"]

  subgraph zBrowser["(1) Owner's browser"]
    portal["Portal<br/>[static app, factory origin]"]
  end

  subgraph factoryHost["Factory host: hosted container, cross-platform desktop or npm start"]
    subgraph zServer["(2) Factory server process"]
      server["Factory server<br/>[Node 24]<br/>Vault key and access tokens in memory"]
      mcpGateway["Factory MCP gateway<br/>[module of the server]<br/>MCP secrets in memory"]
      linkGateway["Gateway<br/>[Rust factory-gateway]"]
    end
    subgraph zVault["(3) Vault"]
      vault[("credentials.sqlite<br/>[encrypted, key kept apart]")]
    end
    subgraph zTask["(4) Factory-managed runtime child"]
      taskRuntime["Copilot runtime<br/>[file tools in its task tree]"]
    end
    subgraph zDraft["(5) Drafting sessions"]
      draftRuntime["Copilot runtime<br/>[no tools]"]
    end
    subgraph zLocalMcp["(6) Local MCP server processes"]
      localMcp["Local MCP servers<br/>[third-party code, process sandbox]"]
    end
  end

  subgraph runnerHost["Runner host: the owner's workstation, server or VM"]
    subgraph zRunner["(7) Runner host process"]
      runner["Runner<br/>[Rust factory-runner]<br/>Per-lease tokens in memory"]
    end
    subgraph zContainer["(8) Session containers"]
      container["Session container<br/>[agent code runs here]"]
    end
  end

  subgraph zPlatforms["(9) GitHub, Azure DevOps, Entra, Copilot service"]
    github["GitHub<br/>[REST, git, Copilot cloud agent]"]
    ado["Azure DevOps"]
    entra["Microsoft Entra ID"]
    copilotApi["Copilot service<br/>[model API]"]
  end

  subgraph zRelay["(10) Relay"]
    relay["iroh-relay<br/>[ciphertext only]"]
  end

  remote["Remote MCP servers<br/>and plugin sources<br/>[third party]"]

  owner -->|"Clicks and typed text"| portal
  portal -->|"JSON with session cookie and CSRF token"| server
  portal -->|"Authenticated receipt preview request"| server
  server -->|"Validated image, no-store and nosniff"| portal
  server -.->|"Events: ids and states, no secrets"| portal
  server -->|"Encrypted grants and MCP secrets"| vault
  server -->|"Device flow, user-to-server tokens"| github
  github -->|"Issue, PR, review and documentation text (untrusted)"| server
  server -.->|"Neutralized text and marker, as the owner"| github
  server -->|"Owner grant; signed createCommitOnBranch<br/>CAS writes (non-secret artifacts, work-items/, runs/, jobs/ YAML)"| github
  github -->|"Artifact branch manifest, metadata JSON, jobs/ YAML,<br/>commit provenance &amp; image bytes (untrusted)"| server
  ado -->|"Work-item and PR text (untrusted)"| server
  server -.->|"Neutralized writes, Entra access token"| ado
  server -.->|"Device flow, refresh token"| entra
  server -.->|"Owner's Copilot token over stdio,<br/>fenced task text"| taskRuntime
  server -.->|"Copilot token, fenced snapshot and documentation text"| draftRuntime
  taskRuntime -.->|"Model calls"| copilotApi
  draftRuntime -.->|"Model calls"| copilotApi
  mcpGateway -.->|"Call with only its own secrets,<br/>result back (untrusted)"| localMcp
  mcpGateway -.->|"Guarded HTTPS, secrets as headers,<br/>result back (untrusted)"| remote
  linkGateway -.->|"Loopback, per-launch token"| server
  runner -.->|"Runner link: leases, loadouts, tool calls,<br/>tokens for one lease"| linkGateway
  runner -.->|"Ciphertext only"| relay
  relay -.->|"Ciphertext only"| linkGateway
  runner -.->|"Copilot token for one lease,<br/>checkout, read-only loadout"| container
  container -.->|"Tool calls (untrusted arguments)"| runner
  container -.->|"Model calls, open egress"| copilotApi
  runner -.->|"Push to the session branch,<br/>token stays on the host"| github
  runner -.->|"Push with a per-push Entra token"| ado

  classDef person fill:#08427b,stroke:#052e56,color:#ffffff
  classDef trusted fill:#1b5e20,stroke:#0d3b12,color:#ffffff
  classDef trustedPlanned fill:#1b5e20,stroke:#0d3b12,color:#ffffff,stroke-dasharray: 6 4
  classDef confinedPlanned fill:#8a5300,stroke:#5c3700,color:#ffffff,stroke-dasharray: 6 4
  classDef untrusted fill:#a31515,stroke:#6e0e0e,color:#ffffff
  classDef untrustedPlanned fill:#a31515,stroke:#6e0e0e,color:#ffffff,stroke-dasharray: 6 4
  classDef external fill:#6b6b6b,stroke:#4d4d4d,color:#ffffff
  classDef externalPlanned fill:#6b6b6b,stroke:#4d4d4d,color:#ffffff,stroke-dasharray: 6 4
  class owner person
  class portal,server,vault trusted
  class mcpGateway,linkGateway,runner trustedPlanned
  class taskRuntime,draftRuntime confinedPlanned
  class localMcp,container untrustedPlanned
  class remote untrusted
  class github,ado,entra,copilotApi external
  class relay externalPlanned
```

## Legend

| Look | Meaning |
|---|---|
| Box with a number, (1) to (10) | A trust zone of [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) rule 3; an arrow that leaves a zone crosses a trust boundary |
| Box without a number | The machine the zones inside it share: the factory host or a runner host |
| Dark blue | The owner |
| Green | Factory code and stores that hold the vault key, tokens or secrets |
| Amber | A Copilot runtime the factory starts on its host: vendor code acting on model output, confined by the factory and holding one token |
| Red | Untrusted code: agent code in session containers, third-party MCP servers and plugin sources |
| Grey | Outside services and the relay: their state is evidence for the factory, their text is untrusted |
| Dashed border | Planned part |
| Solid arrow | A flow that exists on `main` today, at least in part |
| Dotted arrow | A planned flow |
| Edge label | The data or token that crosses; "(untrusted)" marks text the factory treats as data |

## Notes

- Zone numbers match ADR 0023 rule 3 and the [threat model](../threat-model.md)'s zone table, which lists what each zone may and may never reach. Colour shows trust, not build status; the dashes show what is planned.
- The factory MCP gateway is a module of the server, so it sits in zone 2; runner tool calls reach it through the gateway and the server. Zone 2 also holds `factory.sqlite`, the task workspaces and, on the desktop, the supervisor that unwraps the vault key. The gateway's loopback hop needs the token the server hands it at launch (ADR 0023 rule 15).
- What never crosses an edge here: a token or message text into an event or the browser; secrets, tokens, prompts or raw transcripts onto a repository's orphan artifact branch (`software-factory-artifacts-<owner-alias>`); MCP secrets onto the runner link, the runner or a container; a git credential or an Azure DevOps token into a container (ADR 0023 rule 10); a refresh token out of the factory ([ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)'s custody table).
- Artifact branch boundary (zone 2 to zone 9): `ArtifactStore` writes only validated non-secret payloads (`manifest.json` v1/v2, `attachments/<uuid>.<ext>`, allow-listed `work-items/<key>.json` and `runs/<run-id>.json`, `jobs/<job-id>/{job.yaml, versions/vN.yaml, runs/<run-key>.yaml}`, and `workers/<runner-id>/meta-<rev>.json`) on an orphan branch (`parents: []`, zero `.github/workflows/`), using REST Git Data API for initial orphan creation and GraphQL `createCommitOnBranch` (`expectedHeadOid` CAS) for signed updates and coalesced metadata batches (`verified === true`). Remote reads (`manifest.json` and `work-items/` capped at 64 KiB, `runs/` capped at 512 KiB, strict YAML 1.2 `jobs/` files with byte caps and zero alias expansion, and receipt-bound image previews verified by git-blob SHA, SHA-256 and image re-validation) are untrusted data. Owner-verified fast-forward accepts remote commits only when GitHub-verified as authored by the connection's owner `subject` with immutable paths preserved and valid schemas; any unverified, third-party, or malformed commit pauses writes and job execution as `drifted` until owner drift-diff review and acknowledgement. Active mirrored runs stay read-only until explicit Take over, which lazily checks latest-commit signature/author provenance and shows pending `customInstructions`/feedback (with a clear-on-takeover option and public-repo visibility warning); a pre-write conditional ETag ref check steps down superseded devices before external mutations. Scheduled-job run outputs and staged drafts pass `neutralizeGitHubText`, byte caps, and secret-pattern redaction before commit, and staged drafts publish to GitHub issues only on explicit owner action through `job_draft_publish_effects` ([issue #91 decision](../../plans/issue-91/adr.md); [ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md); [ADR 0029](../../adr/0029-scheduled-jobs-on-the-artifact-branch.md); [branch metadata sync design](../../superpowers/specs/2026-12-10-branch-metadata-sync-design.md)).
- What the picture can't show: the process sandbox that keeps zone 6, and later zone 4, from the data directory, the vault, its key and the loopback listeners (ADR 0023 rules 12 to 14); the permission handler that keeps zone 4 inside its tree ([ADR 0013](../../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md)); the network guard on calls to remote servers and plugin sources; the neutralizer on every write to a platform.
- Accepted risks visible here: the Copilot token in zone 8 and its open egress, drawn only to the Copilot service (AR1, AR2); GitHub's Copilot cloud agent reading the issue by itself inside zone 9 (AR8). The threat model lists all nine.
- GitHub-managed runs appear only as the server's reads and neutralized writes on GitHub: the assignment, `@copilot` comments, review requests and held workflow runs ([ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md)).
- Which grant each GitHub call uses is ADR 0022's decision; the labels name only the kind of token. A runner on the same network, or one reached through a hole-punched path, uses the same runner link ([D1](d1-deployment-and-runner-topologies.md)).
- Open: spike G-1 (the process sandbox in every deployment mode) and spikes TR-1 to TR-3 in the threat model.

## Sources

[ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) · [ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md) · [ADR 0029](../../adr/0029-scheduled-jobs-on-the-artifact-branch.md) · [Threat model](../threat-model.md) · [ADR 0007](../../adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) · [ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md) · [ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md) · [ADR 0013](../../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) · [ADR 0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) · [ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) · [ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) · [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) · [C2 · Containers](c2-containers.md) · [S9 · MCP tool call](s9-mcp-tool-call.md) · [Factory MCP gateway spec](../../superpowers/specs/2026-11-29-factory-mcp-gateway-design.md) · [BYOC runner design](../../superpowers/specs/2026-11-29-byoc-runner-design.md) · [Glossary](../../../GLOSSARY.md)
