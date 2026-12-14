# C3b · Runner components

How do the CLI, local browser UI and background service share one runner?

```mermaid
flowchart TB
  Owner["Owner"] --> CLI["factory-runner CLI"]
  Owner --> UI["Embedded loopback UI"]
  CLI --> State["Settings, pairing and key storage"]
  UI --> State
  CLI --> Control["Local control channel"]
  UI --> Control
  Service["Per-user OS service"] -->|Starts| Daemon["factory-runner run"]
  Control --> Daemon
  Daemon --> State
  Daemon --> Link["iroh link client"]
  Link <-->|Pairing, hello, heartbeat| Gateway["factory-gateway"]
  classDef person fill:#08427b,color:#fff
  classDef product fill:#1168bd,color:#fff
  classDef outside fill:#6b6b6b,color:#fff
  class Owner person
  class CLI,UI,State,Control,Daemon,Link,Gateway product
  class Service outside
```

Dark blue is the owner, blue the product, grey the OS. The [Rust workspace](../../../src-byoc/)
also includes engine, Git and session components used by proofs. The factory does
not dispatch issue runs to them. See [S7](s7-pair-a-runner.md) for pairing,
[ADR 0027](../../adr/0027-byoc-runner-embedded-ui-and-per-user-service.md) for packaging
and [S8](s8-byoc-run.md) for proposed dispatch.
