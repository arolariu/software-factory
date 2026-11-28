---
status: proposed
---

# Skills and MCP servers live in the factory and reach agents only through BYOC runners

Software Factory keeps the skills and MCP servers its agents work with:

- They're stored as versioned records in `factory.sqlite`, with their secret values in the vault.
- The instance owner uploads or writes any skill, and adds any MCP server with the tools it exposes. Every edit is a new version.
- When a run starts, the requester chooses each role's skills and tools: its **loadout**. The run pins those exact versions.

Loadouts reach agents only through a third work mode, **BYOC** (bring your own compute):

- A **runner**, defined by the factory and installed on compute the requester provides, runs every session of the run, each in its own microVM.
- The runner injects each session's loadout there.
- GitHub-managed and factory-managed runs get nothing from the stores.

## Why

**GitHub-hosted Copilot can't take the stores today:**

- The runtime bundled with our SDK rejects client tools and permission handlers on cloud sessions.
- Nothing documents whether the cloud sandbox honors static MCP or skill settings.
- GitHub-managed sessions take only text, plus agent profiles committed to a repository.

**A runner can inject them natively.** It runs local SDK sessions, which accept skill directories, MCP servers and per-server tool allowlists.

**Keeping the stores in the factory** means:

- agents get the same capabilities wherever they run;
- nothing is committed to a target repository;
- one edit reaches the next run.

**One runner covers more than GitHub.** A runner needs only a git remote, so BYOC works for any repository the factory can connect. It replaces the deferred Azure DevOps runner.

**This amends [ADR 0005](0005-how-the-parts-connect.md)** for BYOC runs. ADR 0005 says "the factory coordinates, GitHub executes". For a BYOC run, the execution layer is the requester's own compute instead. The factory process itself still never runs any of these:

- repository code;
- MCP server commands;
- skill scripts.

## Considered options

- **Inject into GitHub-hosted runs now,** as instruction text or remote MCP servers.
  - Text loads every skill up front and hits GitHub's limits on instructions.
  - Remote servers are unproven in the sandbox. Third-party secrets would have to live in GitHub's settings or sessions.
  - The requester chose "nothing until BYOC".
- **Commit skills, agent profiles and plugin settings to target repositories.**
  - It's native to GitHub.
  - It changes every repository, which [team runs](../superpowers/specs/2026-11-28-github-team-runs-design.md) forbid.
- **A git-backed store.**
  - For: history, diffs and sharing between instances.
  - Against: a second store beside SQLite, git on the factory host, and a three-part backup.
  - Rejected. Export can come later.
- **Whole Agent Plugins packages as the unit.**
  - For: existing packages import easily.
  - Against: it's coarser than choosing skills and tools one by one, and every package's secrets must be pulled out.
  - Rejected. Importing packages can come later.
- **The runner for every run.**
  - For: one path, with full injection.
  - Against: the factory would take on sandboxing, worker lifecycle and recovery for work that GitHub already hosts.
  - Rejected. BYOC is a choice per run.

## Consequences

- **The stores ship before anything consumes them.** Settings previews the loadouts a BYOC run would resolve to, so resolution can be tested without a runner.
- **The runner needs its own design.** That design covers its contract with the factory, its microVM isolation and how it gets credentials. Until then, BYOC is shown as unavailable.
- **MCP server secrets stay in the vault.** They leave it only for two uses:
  - the factory's own tool listing of that server;
  - a BYOC session that chose that server, on the requester's own compute.

  Each secret is confirmed for the server's current target, so editing the URL or command never carries credentials to a new place unnoticed.
- **Plans and verdicts in BYOC runs** arrive through the built-in `software-factory` tools instead of a fenced JSON block, under the same validation rules.
- **Pinned versions are permanent.** A version that a run references can be archived, but never deleted.

```mermaid
flowchart LR
    O([Instance owner]) -->|upload, edit| S[(Skill store and<br/>MCP server store<br/>factory.sqlite)]
    O -->|secret values| V[(Vault<br/>credentials.sqlite)]
    R([Requester]) -->|default loadouts,<br/>Start BYOC run| F[Factory]
    S --> F
    F -->|pins versions| L[(Resolved loadouts)]
    L -->|runner API, one session at a time| RN[Runner on the<br/>requester's compute]
    V -->|that session's secrets| RN
    RN --> M[microVM: Copilot SDK session<br/>skills, chosen MCP tools,<br/>software-factory tools]
```

See the [design](../superpowers/specs/2026-11-28-skill-and-mcp-server-stores-design.md) and the [diagrams](../architecture/skill-and-mcp-stores/README.md).
