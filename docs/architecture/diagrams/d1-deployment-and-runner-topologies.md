# D1 · Deployment and runner topologies

How does the owner reach a server, and how can a runner connect separately?

```mermaid
flowchart TB
  Browser["Browser"] -->|Local development| Local["Node on loopback"]
  Browser -->|HTTPS| Ingress["Hosted ingress"]
  Ingress -->|HTTP| Image["Non-root Linux container"]
  Desktop["Tauri WebView"] --> Proxy["Native proxy and supervisor"]
  Proxy -->|Private loopback channel| Child["Node sidecar"]
  Local --> DevData[("Local data directory")]
  Image --> HostData[("Private /data volume")]
  Child --> NativeData[("Desktop data and OS key store")]
  subgraph Optional["Optional runner link for an instance"]
    Node["Node process"] <-->|stdin and stdout| Gateway["Rust gateway"]
    Runner["Runner"] <-->|Direct path| Gateway
    Runner <-->|Relayed path| Relay["iroh relay"]
    Relay <--> Gateway
  end
```

The three deployments are alternatives, not replicas sharing a database. An iroh
relay is optional. A loopback address in a container is not the host's loopback;
publish the intended UDP port and advertise an address reachable from the runner.
This does not expose the gateway's process-control channel.

[Deployment](../README.md#deployment) · [Gateway supervisor](../../../src/server/slices/runners/gateway-supervisor.ts) ·
[ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md)
