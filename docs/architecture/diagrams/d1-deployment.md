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
  Child --> NativeData[("Desktop databases")]
  Child -.->|Request new key only when no vault is required| Proxy
  Proxy --> NativeKey[("Keychain, Secret Service or DPAPI-protected file")]
```

The three deployments are alternatives, not replicas sharing a database.
All three check for credential references and pending cleanup under the
instance lock. Either requires an initialized vault and matching key,
even if the key survived a partial restore. Before acknowledging cleanup,
the server verifies the live entries and requires each retired entry or
its [durable deletion receipt](../data-model.md#retired-credentials).

If only the application database is present, the supervisor waits for the
sidecar to check that database before creating a native key. No key travels
over HTTP.

[Deployment](../README.md#deployment) ·
[ADR 0036](../../adr/0036-serve-a-static-sveltekit-portal-from-fastify.md)
