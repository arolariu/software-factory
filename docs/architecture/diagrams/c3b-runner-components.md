# C3b · Runner components

How do the CLI, local browser UI, background service and session manager share one runner?

```mermaid
flowchart TB
  Owner["Owner"] --> CLI["factory-runner CLI"]
  Owner --> UI["Embedded loopback UI"]
  CLI --> State["Settings, pairing, lease & outbox state"]
  UI --> State
  CLI --> Control["Local control channel"]
  UI --> Control
  Service["Per-user OS service"] -->|Starts| Daemon["factory-runner run"]
  Control --> Daemon
  Daemon --> State
  Daemon --> Link["LinkWorker (iroh 1.5.0 duplex)"]
  Link <-->|Leases, loadouts, tokens, events, tool.call| Gateway["factory-gateway"]
  Daemon --> SessionMgr["SessionManager"]
  SessionMgr --> Materializer["Loadout materializer (/loadout/plugin)"]
  SessionMgr --> Git["gitoxide clone & isolated push.git"]
  SessionMgr --> Driver["Container driver (bollard)"]
  SessionMgr --> Adapter["copilot-sdk 2.0.4, WriteScope & SDK MCP shim"]
  Driver --> Engine["Docker / Podman / Rancher"]
  Engine --> Container["Session container (copilot-cli 1.0.117)"]
  Materializer -->|/loadout ro| Container
  Git -->|/workspace rw| Container
  Adapter <-->|127.0.0.1 SDK + built-in/MCP tools| Container
  Adapter -->|session.events, tool.call, question.ask| Link
  Git -->|Diff validation & HTTPS push| GitHub["GitHub.com"]
  Container -->|Model calls| Copilot["GitHub Copilot"]
  classDef person fill:#08427b,color:#fff
  classDef product fill:#1168bd,color:#fff
  classDef outside fill:#6b6b6b,color:#fff
  class Owner person
  class CLI,UI,State,Control,Daemon,Link,Gateway,SessionMgr,Materializer,Git,Driver,Adapter,Container product
  class Service,Engine,GitHub,Copilot outside
```

Dark blue is the owner, blue the product, grey external systems and host services.
`SessionManager` admits leases over the duplex `LinkWorker` (`iroh 1.5.0`, capabilities
`sessions.v1` and `mcp.shim.v1`), verifies SHA-256 blobs into a read-only `/loadout/plugin`
mount (hooks and LSPs stripped), enforces `WriteScope` for scoped planner/reviewer paths,
forwards pinned remote HTTPS MCP tools via the SDK MCP shim (`<server>__<tool>`), and
commits inside the container before validating diffs and pushing from an isolated host
`push.git` repository. See [S7](s7-pair-a-runner.md) for pairing,
[S8](s8-byoc-run.md) for the live single-PR run sequence, [S9](s9-mcp-tool-call.md) for
MCP calls and [ADR 0027](../../adr/0027-byoc-runner-embedded-ui-and-per-user-service.md)
for packaging.
