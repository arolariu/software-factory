# D1 · Deployment

How does the owner reach the server in each deployment?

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
```

The three deployments are alternatives, not replicas sharing a database.

[Deployment](../README.md#deployment) ·
[ADR 0036](../../adr/0036-serve-a-static-sveltekit-portal-from-fastify.md)
