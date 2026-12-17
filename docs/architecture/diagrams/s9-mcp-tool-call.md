# S9 · MCP tool call

How does a BYOC session call a remote MCP tool without receiving server credentials?

```mermaid
sequenceDiagram
  autonumber
  participant S as Session (in its container)
  participant R as Runner (MCP shim, link client)
  participant G as Gateway (Rust, iroh)
  participant F as Factory MCP gateway (in the server)
  participant V as Vault
  participant M as Remote HTTPS MCP server
  Note over S,R: The shim registers tool definitions, not server configuration or secrets.
  S->>R: Call acme__create_ticket with arguments
  alt Runner link is down
    R-->>S: Tool failed: GATEWAY_UNREACHABLE, the session continues
  else Runner link is up
    R->>G: tool.call (leaseId, epoch, sessionId, callId, tool, arguments)
    G->>F: Forward over private stdio NDJSON pipe (ADR 0028)
    F->>F: Check lease, epoch, active run, call ID, role pins and limits
    alt Not allowed, or over a limit
      Note over F: Refuse before contacting the remote server
    else Allowed
      alt Remote HTTPS server
        opt No reusable client for this run and server version
          F->>V: Resolve confirmed server credentials
          V-->>F: Values, held in memory only
          F->>M: Initialize and list tools over guarded HTTPS
          M-->>F: Live tool definitions
        end
        alt Live canonical schema hash differs from pinned schema_hash
          F->>F: Attempt to save changed listing and record an activity note
          Note over F: Refused: TOOL_CHANGED
        else Hash matches
          F->>M: tools/call with server_tool_name, 60 s timeout (sends cancellation on timeout)
          M-->>F: Result
          F->>F: Limit result size and audit metadata
        end
      else Local stdio server (deferred until ADR 0023 sandbox proof)
        Note over F: Refused: SANDBOX_UNAVAILABLE (ADR 0017 rule 11)
      end
    end
    F-->>G: Reply over stdio NDJSON: ToolCallResult or refusal code
    G-->>R: Reply over iroh QUIC runner link
    R-->>S: Tool result (or blob.get fetch for spilled results)
  end
  Note over F,V: Only the factory resolves server credentials for the HTTPS request.
```

The [gateway](../../../src/server/slices/mcp-gateway/module.ts) looks up the
delivered tool name in the pinned role rather than splitting the name. It
deduplicates call IDs for ten minutes per session. Results above 768 KiB and
up to 1 MiB use a lease-scoped, in-memory blob for 60 seconds. Larger results
fail with `RESULT_TOO_LARGE`. The [audit](../../../src/server/slices/mcp-gateway/audit.ts)
records metadata, not arguments or results.

[Built-in tools](../../../src/server/slices/runners/tools.ts) are separate.
`ask_owner` uses `question.ask` and `question.answer`, not an MCP server.

[ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) ·
[ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md) ·
[Runner components](c3b-runner-components.md) · [Limits](../runtime-capability-matrix.md#limits-and-recovery)
