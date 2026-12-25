# D1 · Deployment

How does the owner reach the server in each deployment?

```mermaid
flowchart TB
  Browser["Browser"] -->|Local development| Local["Node on loopback"]
  Browser -->|HTTPS| Ingress["Hosted ingress"]
  Ingress -->|HTTP| Image["Non-root Linux container"]
  Desktop["Tauri WebView"] --> Proxy["Native proxy and supervisor"]
  Proxy -->|Private loopback channel| Child["Node sidecar"]
  Proxy -->|Starts again if it stops| Child
  Local --> DevData[("Local data directory")]
  Image --> HostData[("Private /data volume")]
  Child --> NativeData[("Desktop databases")]
  Child -.->|Request new key only when no vault is required| Proxy
  Child -->|Status lines on a pipe| Proxy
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

The window opens on a start screen that comes with the app, and goes to the
proxy once a sidecar is ready. The proxy keeps its port while the app runs, so
the page keeps its address when the sidecar restarts. In between, the proxy
answers `503`. A sidecar that stops for the fourth time within five minutes
[waits for the owner](../../operations.md#desktop).

The sidecar's output is a pipe that only the app reads. It carries the start-up
lines, and after `ready` [one message per line](../README.md#desktop-messages): what's
waiting for the owner, and what has just ended. The app sends nothing back. It
stops the sidecar by closing another pipe, the sidecar's input.

[Deployment](../README.md#deployment) ·
[ADR 0036](../../adr/0036-serve-a-static-sveltekit-portal-from-fastify.md)
