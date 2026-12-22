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
  Child -.->|New key permitted after checking existing data| Proxy
  Proxy --> NativeKey[("OS key store")]
```

The three deployments are alternatives, not replicas sharing a database.

If only the application database is present, the supervisor waits for the
sidecar to check that database under the instance lock before creating a
native key. A partial restore with pending cleanup or other credential
references requires the original vault and key. No key travels over HTTP.

[Deployment](../README.md#deployment) ·
[ADR 0036](../../adr/0036-serve-a-static-sveltekit-portal-from-fastify.md)
