# S9 · MCP tool call

> **Proposed.** The current runner link gateway is not an MCP tool broker.

**Question it answers:** how does a BYOC session's tool call travel through the runner's MCP shim, the runner link and the factory MCP gateway to a remote or local MCP server and back, and where is it refused?

```mermaid
sequenceDiagram
  autonumber
  participant S as Session (in its container)
  participant R as Runner (MCP shim, link client)
  participant G as Gateway (Rust, iroh)
  participant F as Factory MCP gateway (in the server)
  participant V as Vault
  participant M as MCP server (remote or local)
  Note over S,R: The shim registered the role's pinned tools through the Rust SDK. Nothing MCP-related is in the container.
  S->>R: Call acme-tracker__create_ticket with arguments
  alt Runner link is down
    R-->>S: Tool failed: GATEWAY_UNREACHABLE, the session continues
  else Runner link is up
    R->>G: tool.call (lease, epoch, session, callId, tool, arguments)
    G->>F: Forward on loopback
    F->>F: Check lease, epoch and run, the role's pinned allowlist, the limits
    alt Not allowed, or over a limit
      Note over F: Refused before any server call: TOOL_NOT_ALLOWED, RATE_LIMITED, CONCURRENCY_LIMITED, RUN_NOT_ACTIVE
    else Allowed
      alt Remote server
        opt First call of this run to this server version
          F->>V: Read this server's secrets
          V-->>F: Values, held in memory only
          F->>M: Guarded HTTPS, secrets as headers: the handshake of the server's revision (ADR 0024 rule 8), tools/list
          M-->>F: Live tool definitions
        end
      else Local server
        opt No process yet for this server version in this run
          F->>V: Read this server's secrets
          V-->>F: Values, held in memory only
          F->>M: Start a sandboxed low-privilege process with only its secrets, then the handshake of the server's revision, tools/list over stdio
          M-->>F: Live tool definitions
        end
      end
      alt Live schema hash differs from the pinned hash
        F->>F: Store a pending listing, raise a tool_changes Needs you item
        Note over F: Refused: TOOL_CHANGED, for the rest of the run
      else Hash matches
        F->>M: tools/call with the server's own tool name, deadline 60 s
        M-->>F: Result
        F->>F: Check the 1 MiB result limit, append tool.called with metadata only
      end
    end
    F-->>G: Reply: the result, or a refusal code
    G-->>R: Reply over the runner link
    R-->>S: Tool result
  end
  Note over F,V: MCP secrets never leave the factory: not on the link, not in the runner, not in the container
```

## Notes

- Everything here is planned (ADR 0017, proposed). Message names (`tool.call`), codes and limits are proposed; `tool.called` is an event kind proposed in ADR 0020 and `tool_changes` a Needs you kind proposed in ADR 0018. The [gateway spec](../../superpowers/specs/2026-11-29-factory-mcp-gateway-design.md#the-s9-walk-through) walks through the numbered steps.
- Step 5 also covers checks the picture folds together: the runner endpoint (`src/server/byoc/`) checks the lease and epoch (`LEASE_NOT_CURRENT`, with detail `LAPSED`, `REVOKED`, `MOVED` or `EPOCH_STALE`), the factory MCP gateway (`src/server/mcp-gateway/`) the rest. `DUPLICATE_CALL`, `SECRET_UNSET` and `SECRET_UNCONFIRMED` refuse there too. Refusals are audited as `tool.called`, folded per minute.
- A reply too large for one link frame travels as a result blob that the runner fetches with `blob.get`; it lives only in memory, for 60 s.
- If the link drops after step 3, the shim answers `CALL_OUTCOME_UNKNOWN` after the deadline and never resends the call. Server failures (`SERVER_FAILED`, `SERVER_AUTH_FAILED`, `SERVER_START_FAILED`, `CALL_TIMEOUT`, `RESULT_TOO_LARGE`) come back as the reply in step 18.
- Built-in tools (`get_run_context`, `submit_plan` and others) take steps 1 to 5 and 18 to 20, but are served by the factory's built-in handlers, not an MCP server. `ask_owner` (renamed from `ask_requester`) uses `question.ask` instead of `tool.call`.
- Local server processes stop after 10 minutes idle and when the run ends; they run in ADR 0023's process sandbox, proven before they merge (ADR 0017 rule 11).
- Open: BYOC Proof 9 decides whether SDK-registered tools carry MCP schemas. If they can't, the shim becomes an MCP endpoint reachable from the container (ADR 0017 rule 5) and steps 1 and 20 change; the rest stays.

## Sources

[ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) · [ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) · [ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md) · [ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md) · [Factory MCP gateway spec](../../superpowers/specs/2026-11-29-factory-mcp-gateway-design.md) · [Plugins and loadouts spec](../../superpowers/specs/2026-11-29-plugins-and-loadouts-design.md) · [C3b · Runner components](c3b-runner-components.md) · [Glossary](../../../GLOSSARY.md)
