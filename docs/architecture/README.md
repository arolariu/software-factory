# Architecture

There are four diagram sets. All are drawn in Excalidraw and have a PNG of each frame.

- **[Software Factory: the whole system](software-factory/README.md)** covers:
  - context, containers and components;
  - deployment;
  - the SQLite stores;
  - the main flows;
  - trust boundaries;
  - what is built, planned or deferred.
- **[GitHub team runs](github-team-runs/README.md)** shows how one run coordinates Copilot cloud agents on one issue, in either work mode.
- **[Skill and MCP server stores](skill-and-mcp-stores/README.md)** shows how the factory keeps skills and MCP servers, and how they will reach agents through BYOC runners.
- **[BYOC runner](byoc-runner/README.md)** shows the runner on the requester's computer: its session containers, its link to the factory on one computer, a LAN or the internet, pairing, sessions, questions, tokens and recovery.

The decisions behind them:

- [ADR 0001: GitHub runs, GitHub-managed or factory-managed](../adr/0001-github-runs-github-managed-or-factory-managed.md)
- [ADR 0002: Frontend: a Svelte app compiled to static files and served from the factory's origin](../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md)
- [ADR 0003: Backend: one Node.js process running a Fastify modular monolith](../adr/0003-backend-one-node-process-fastify-modular-monolith.md)
- [ADR 0004: Storage: embedded SQLite, with credentials in a separate encrypted file](../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md)
- [ADR 0005: How the parts connect: one origin, server-owned state, GitHub as the execution layer](../adr/0005-how-the-parts-connect.md)
- [ADR 0006: Skills and MCP servers live in the factory and reach agents only through BYOC runners](../adr/0006-skills-and-mcp-servers-reach-agents-through-byoc-runners.md)
- [ADR 0007: BYOC sessions run in containers, on a cross-platform Rust runner that owns them](../adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md)
- [ADR 0008: Runners reach the factory over one runner link, made with iroh](../adr/0008-runners-reach-the-factory-over-one-iroh-link.md)
- [ADR 0009: BYOC credentials are issued on demand and rotated when the work ends](../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md)

The [UI/UX vision](../ux/ui-ux-vision.md) describes what the portal looks like and how it behaves. The [glossary](../../GLOSSARY.md) defines the words used throughout.
