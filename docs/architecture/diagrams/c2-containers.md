# C2 · Processes and stores

Which processes own the UI, the databases, local execution and the runner link?

```mermaid
flowchart TB
  UI["Svelte portal"] <-->|Same-origin HTTP and SSE| Server["Fastify server"]
  subgraph Host["Factory host"]
    Server --> App[("factory.sqlite")]
    Server --> Vault[("credentials.sqlite")]
    Server -->|Supervises| SDK["Local Copilot runtime"]
    Server -->|Git operations| Work["Run workspace"]
    SDK -->|Issue-run file and shell tools| Work
    Server <-->|Private stdio NDJSON| Gateway["factory-gateway"]
  end
  Gateway <-->|iroh 1.5.0 QUIC| Runner["factory-runner + session containers"]
  Server -->|API and Git| GitHub["GitHub.com"]
  Server -->|MCP gateway: guarded HTTPS| MCP["Remote HTTPS MCP servers"]
  Runner -->|HTTPS Git clone & push| GitHub
  Runner -->|Container model calls| Copilot["Copilot service"]
  SDK --> Copilot
  classDef product fill:#1168bd,color:#fff
  classDef outside fill:#6b6b6b,color:#fff
  class UI,Server,App,Vault,Work,Gateway,Runner product
  class GitHub,Copilot,SDK,MCP outside
```

Blue represents product components and storage; grey represents external software
and services. The local SDK runtime runs on the host; tool-less drafting does not
have workspace tools. `factory-gateway` carries the `iroh 1.5.0` runner link over
private stdio NDJSON pipes, while `src/server/slices/mcp-gateway/` inside the Fastify
server authorizes and executes remote HTTPS MCP calls with vault secrets (local
stdio MCP returns `SANDBOX_UNAVAILABLE`).

[Server components](c3a-factory-server-components.md) · [Data model](../data-model.md) ·
[ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md)
