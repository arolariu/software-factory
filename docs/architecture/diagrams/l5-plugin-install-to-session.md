# L5 · Plugin install to session

> **Live for BYOC runs** with pinned skills, ADR 0016 plugins (`/loadout/plugin`, hooks and LSPs stripped) and remote HTTPS MCP tools (`src/server/slices/mcp-gateway/`). Local stdio MCP servers return `SANDBOX_UNAVAILABLE`. GitHub-managed and factory-managed runs never load owner plugins.

**Question it answers:** who does what, step by step, from the owner installing a plugin to a BYOC session that sees the loadout plugin and calls one of the plugin's MCP tools?

```mermaid
flowchart TB
  subgraph ownerLane["Owner, in the portal"]
    s1["(1) Installs a plugin:<br/>archive, or Git URL at a commit"]
    s3["(3) Reviews parts, files and commands,<br/>sets the MCP secrets, clicks Install"]
    s5["(5) Clicks List tools<br/>on the plugin's MCP server"]
    s7["(7) Accepts the tool listing"]
    s8["(8) Starts a BYOC run: Configure run<br/>shows every enabled item pre-selected"]
  end

  subgraph factoryLane["Factory: stores, loadouts, factory MCP gateway"]
    s2["(2) Imports: safe unpack, normalize to typed parts,<br/>count hidden characters, SHA-256 tree hash"]
    s4["(4) The version becomes current,<br/>its MCP server joins the store"]
    s6["(6) Lists the server's tools<br/>and hashes each definition"]
    check{"Standalone and embedded skill YAML<br/>valid before and after BYOC adaptation?"}
    repair["Block new use until a corrected<br/>skill or plugin version is saved"]
    s9["(9) Pins each role's loadout:<br/>version ids and hashes"]
    s10["(10) Offers a lease to the runner"]
    s12["(12) Serves the manifest and blobs,<br/>for that lease only"]
    s19["(19) Checks the role's allowlist, calls<br/>the MCP server with vault secrets"]
  end

  subgraph runnerLane["Runner"]
    s11["(11) Accepts the lease,<br/>asks loadout.get"]
    s13["(13) Fetches missing blobs by hash,<br/>verifies and caches them"]
    s14["(14) Writes the loadout plugin to /loadout,<br/>registers the tools through the SDK"]
    s15["(15) Starts the container and the session,<br/>with /loadout as its plugin directory"]
    s18["(18) The MCP shim sends tool.call<br/>over the runner link"]
  end

  subgraph sessionLane["Session, in its container"]
    s16["(16) Sees the plugin's skills,<br/>instructions and custom agents"]
    s17["(17) Calls the plugin's tool<br/>acme-tracker__create_ticket"]
    s20["(20) Gets the result"]
  end

  s1 -.-> s2
  s2 -.-> s3
  s3 -.-> s4
  s4 -.-> s5
  s5 -.-> s6
  s6 -.-> s7
  s7 -.-> s8
  s8 -.-> check
  check -->|No| repair
  check -->|Yes| s9
  s9 -.-> s10
  s10 -.-> s11
  s11 -.-> s12
  s12 -.-> s13
  s13 -.-> s14
  s14 -.-> s15
  s15 -.-> s16
  s16 -.-> s17
  s17 -.-> s18
  s18 -.-> s19
  s19 -.-> s20

  classDef personPlanned fill:#08427b,stroke:#052e56,color:#ffffff,stroke-dasharray: 6 4
  classDef planned fill:#1168bd,stroke:#0b4884,color:#ffffff,stroke-dasharray: 6 4
  class s1,s3,s5,s7,s8 personPlanned
  class s2,s4,s6,s9,s10,s12,s19,s11,s13,s14,s15,s18,s16,s17,s20 planned
```

## Legend

| Look | Meaning |
|---|---|
| Lane "Owner, in the portal" | What the owner clicks: Settings › Plugins, Settings › MCP servers, Configure run |
| Lane "Factory" | The customization stores, loadout resolution and the factory MCP gateway, in the factory server |
| Lane "Runner" | The runner's link client, loadout materializer and cache, and MCP shim |
| Lane "Session" | The BYOC session's Copilot runtime, in its session container |
| Dark blue, dashed border | A step the owner takes (planned) |
| Blue, dashed border | A step the product takes (planned) |
| Dotted arrow | The next step (planned) |

## Notes

- Everything here is planned (ADRs 0016 and 0017, proposed). Route, message and table names are proposals from the [plugins and loadouts spec](../../superpowers/specs/2026-11-29-plugins-and-loadouts-design.md).
- Step 2 counts hidden characters decoded from skill metadata keys and values as well as literal characters. The loadout preview uses the saved count.
- Steps 5 to 7 repeat for each MCP server in the plugin. A server without its secrets or an accepted listing isn't offered (`SECRET_UNSET`, `LISTING_NEEDED`), but the plugin's skills, instructions and custom agents are.
- In step 6, a local server is started on the factory host as a separate low-privilege process (ADR 0017 rules 10 and 11); a remote one is reached over guarded HTTPS.
- In step 8, "enabled" means offered and in that role's default loadout; a plugin joins every role's default loadout when it is installed. Configure run appears only for runtimes that declare the customizations capability; Start run without it uses the enabled items.
- Steps 9 to 20 run for each session. Sessions of one role share one manifest, and a runner fetches no blob it already has in its cache.
- Step 14 writes nothing MCP-related into the container; the plugin's MCP server stays in the factory. Hooks, language servers and commands are stored but not delivered ("Not used yet").
- Steps 17 to 20 are [S9](s9-mcp-tool-call.md) in short.
- An update repeats steps 1 to 4 as a review that the owner accepts or rejects (the `plugin_update` Needs you kind, proposed in ADR 0018). Runs already started keep the versions they pinned.
- Open: spike P-1 (a read-only plugin directory per session through Rust SDK 2.0.4) and BYOC Proof 9 (SDK-registered tools with MCP schemas).

## Sources

[ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) · [ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) · [Plugins and loadouts spec](../../superpowers/specs/2026-11-29-plugins-and-loadouts-design.md) · [Factory MCP gateway spec](../../superpowers/specs/2026-11-29-factory-mcp-gateway-design.md) · [M5 · Customization versions](m5-customization-versions.md) · [S9 · MCP tool call](s9-mcp-tool-call.md) · [Runtime capability matrix](../runtime-capability-matrix.md) · [Glossary](../../../GLOSSARY.md)
