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
  Gateway <-->|iroh| Runner["factory-runner"]
  Server -->|API and Git| GitHub["GitHub.com"]
  SDK --> Copilot["Copilot service"]
  classDef product fill:#1168bd,color:#fff
  classDef outside fill:#6b6b6b,color:#fff
  class UI,Server,App,Vault,Work,Gateway,Runner product
  class GitHub,Copilot,SDK outside
```

Blue represents product components and storage; grey represents external software
and services. The SDK runtime runs on the host. Tool-less drafting does not have
the workspace tools. The optional gateway is not an MCP proxy.

[Server components](c3a-factory-server-components.md) · [Data model](../data-model.md) ·
[ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md)
