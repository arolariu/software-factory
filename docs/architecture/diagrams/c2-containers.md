# C2 · Processes and stores

Which processes own the UI, the databases and local execution?

```mermaid
flowchart TB
  UI["Browser · Svelte 5 and SvelteKit router"] <-->|Static files, same-origin JSON and SSE| Server["Fastify · one application listener"]
  subgraph Host["Factory host"]
    Server --> Web["dist/web · static adapter output"]
    Server --> App[("factory.sqlite")]
    Server --> Vault[("credentials.sqlite")]
    Server -->|Supervises| SDK["Local Copilot runtime"]
    Server <-->|Screened text and call locations over pipes| Compiler["Offline C# indexer"]
    Server -->|Git operations| Work["Run workspace"]
    SDK -->|Issue-run file and shell tools| Work
    Server -->|Committed refs, tracker and local merges| Classic["Classic Git repository"]
  end
  Server -->|API and Git| GitHub["GitHub.com"]
  Server -->|Guarded HTTPS tool listing| MCP["Remote HTTPS MCP servers"]
  Server -->|Optional export| Collector["OTLP collector"]
  SDK --> Copilot["Copilot service"]
  classDef product fill:#1168bd,color:#fff
  classDef outside fill:#6b6b6b,color:#fff
  class UI,Server,Web,App,Vault,Work,Compiler product
  class GitHub,Copilot,SDK,MCP,Classic,Collector outside
```

Blue represents product components and storage; grey represents external software
and services. The container and native desktop sidecar ship the same static portal
and Node server. SvelteKit runs no production listener, server loader or proxy.
The local SDK runtime runs on the host; tool-less drafting does not
have workspace tools. The server can list tools on a public HTTPS MCP server at
the owner's request. Neither runtime calls owner-configured tools. Only indexing
starts the compiler child; it receives neither a checkout nor a credential.

[Server components](c3a-factory-server-components.md) · [Data model](../data-model.md) ·
[ADR 0036](../../adr/0036-serve-a-static-sveltekit-portal-from-fastify.md) ·
[ADR 0037](../../adr/0037-two-execution-runtimes.md) ·
[ADR 0045](../../adr/0045-bind-csharp-calls-with-a-bundled-compiler.md)
