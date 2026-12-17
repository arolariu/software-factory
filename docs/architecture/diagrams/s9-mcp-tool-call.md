# S9 · MCP tool call

> **Live for remote HTTPS MCP servers** (`src/server/slices/mcp-gateway/`). Local stdio MCP servers return `SANDBOX_UNAVAILABLE` until the ADR 0023 OS-sandbox proof passes.

**Question it answers:** how does a BYOC session's tool call travel through the runner's MCP shim, the runner link and the factory MCP gateway to a remote HTTPS MCP server and back, and where is it refused?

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
  S->>R: Call acme__create_ticket with arguments
  alt Runner link is down
    R-->>S: Tool failed: GATEWAY_UNREACHABLE, the session continues
  else Runner link is up
    R->>G: tool.call (leaseId, epoch, sessionId, callId, tool, arguments)
    G->>F: Forward over private stdio NDJSON pipe (ADR 0028)
    F->>F: 7-step fail-closed authz: lease/epoch, active run, duplicate callId, pinned run_loadout_items, concurrency/rate limits
    alt Not allowed, or over a limit
      Note over F: Refused before any server call: LEASE_NOT_CURRENT, RUN_NOT_ACTIVE, DUPLICATE_CALL, TOOL_NOT_ALLOWED, CONCURRENCY_LIMITED, RATE_LIMITED
    else Allowed
      alt Remote HTTPS server (built)
        opt First call of this run to this server version
          F->>V: Read this server's ${NAME} secrets (confirmed for pinned target)
          V-->>F: Values, held in memory only
          F->>M: Guarded HTTPS (network-guard: public IP, no redirects, TLS): initialize + paged tools/list
          M-->>F: Live tool definitions
        end
        alt Live canonical schema hash differs from pinned schema_hash
          F->>F: Record pending listing in mcp_tool_listings, raise run attention note
          Note over F: Refused: TOOL_CHANGED, for the rest of the run
        else Hash matches
          F->>M: tools/call with server_tool_name, 60 s timeout (sends cancellation on timeout)
          M-->>F: Result
          F->>F: Enforce 1 MiB cap (spill &gt;768 KiB to 60 s memory result blob), scrub secrets from errors, record metadata-only byoc_tool_audit
        end
      else Local stdio server (deferred until ADR 0023 sandbox proof)
        Note over F: Refused: SANDBOX_UNAVAILABLE (ADR 0017 rule 11)
      end
    end
    F-->>G: Reply over stdio NDJSON: ToolCallResult or refusal code
    G-->>R: Reply over iroh QUIC runner link
    R-->>S: Tool result (or blob.get fetch for spilled results)
  end
  Note over F,V: MCP secrets never leave the factory vault: not on the link, not in the runner, not in the container
```

## Notes

- **Implemented for remote HTTPS MCP servers (`src/server/slices/mcp-gateway/` &amp; `src-byoc/runner/src/session/adapter.rs`):** `factory-runner` registers every pinned MCP tool from `loadout.get` as an SDK tool via `copilot-sdk =2.0.4` (`mcp.shim.v1`) and passes zero MCP server configs or secrets into the session container.
- **Transport &amp; authz:** `factory-gateway` exchanges NDJSON frames with Fastify over private stdio pipes ([ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md)). `src/server/slices/runners/` validates lease/epoch (`LEASE_NOT_CURRENT` with detail `LAPSED`, `REVOKED`, `MOVED`, or `EPOCH_STALE`), and `src/server/slices/mcp-gateway/` enforces run activity, 10-minute `callId` deduplication (`DUPLICATE_CALL`), pinned `run_loadout_items` lookup (never parsing `<server>__<tool>`), concurrency (`<= 4` per session) and rate (`<= 60/min` per run) limits, and confirmed vault secrets (`SECRET_UNSET` / `SECRET_UNCONFIRMED`).
- **Large results &amp; audit:** Inline results cap at 768 KiB; results up to 1 MiB spill to a 60-second in-memory result blob fetched via `blob.get`, and larger results fail with `RESULT_TOO_LARGE`. Every call writes metadata only (`id`, `run_id`, `session_row_id`, `role`, `server_id`, `tool_name`, `outcome`, `error_code`, `duration_ms`, `request_bytes`, `response_bytes`, `occurred_at`) to `byoc_tool_audit` — never arguments, results, or secret values.
- **Built-in tools:** Non-namespaced built-in tools (`get_run_context`, `report_progress`, `report_finding`) are handled by `src/server/slices/runners/tools.ts`; `ask_owner` (renamed from `ask_requester` per ADR 0017 rule 7) uses `question.ask` / `question.answer`.
- **Local stdio MCP servers:** Refused with `SANDBOX_UNAVAILABLE` at gateway runtime and rejected during BYOC loadout preview (`BYOC_LOCAL_MCP_UNSUPPORTED`) until ADR 0023's OS-level process-sandbox proof passes (ADR 0017 rule 11).

## Sources

[ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) · [ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) · [ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md) · [ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md) · [ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md) · [BYOC runner and Software Factory runtime integration](../../superpowers/specs/2026-12-13-byoc-runtime-integration-design.md) · [Factory MCP gateway spec](../../superpowers/specs/2026-11-29-factory-mcp-gateway-design.md) · [C3b · Runner components](c3b-runner-components.md) · [Glossary](../../../GLOSSARY.md)
