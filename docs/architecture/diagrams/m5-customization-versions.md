# M5 · Customization versions

> **Proposed update review.** Versioned stores and [BYOC loadout pinning](l5-plugin-install-to-session.md)
> already exist. The pending plugin review and **Needs you** states below are proposed.

**Question it answers:** how does a version of a skill, a plugin or an MCP server move from imported or edited to current, superseded and archived, and where do the plugin update review and the MCP tool-listing acceptance fit?

```mermaid
stateDiagram-v2
  state "Imported or edited" as imported
  state "In review" as in_review
  state "Discarded" as discarded
  state "Superseded" as superseded
  state "Archived" as archived

  state Current {
    state setup_check <<choice>>
    state "Offered to new runs" as offered
    state "Listing needed" as listing_needed
    state "Listing pending review" as listing_pending
    [*] --> setup_check
    setup_check --> offered : skill or plugin version, or server with an unchanged target
    setup_check --> listing_needed : new server, or changed target
    listing_needed --> listing_pending : owner lists tools, secrets set and confirmed
    listing_pending --> offered : owner accepts the listing
    offered --> listing_pending : gateway or owner finds changed tools
  }

  [*] --> imported : save a skill, add a server version, import a plugin
  imported --> Current : skill or MCP server version
  imported --> in_review : plugin version, install or update
  in_review --> Current : owner accepts the diff
  in_review --> discarded : owner rejects, or a newer import replaces it
  discarded --> [*]
  Current --> superseded : a newer version becomes current
  Current --> archived : owner archives the entry
  superseded --> archived : owner archives the entry
  archived --> Current : owner restores, this is the current version
  archived --> superseded : owner restores, an older version
  archived --> [*] : owner deletes the entry, refused while referenced

  note right of superseded : Still serves the runs that pinned it
```

## Notes

- The states belong to one version of a skill, a plugin or an MCP server, a plugin's own servers included. State names are proposals ([plugins and loadouts spec](../../superpowers/specs/2026-11-29-plugins-and-loadouts-design.md)); *In review* and *Discarded* apply to plugin versions only, and the `plugin_update` Needs you kind (proposed in ADR 0018) announces an update in review. Rejecting a first install removes the plugin.
- **Pinned by runs.** When a run starts, each role pins the current versions it gets, by id and hash (ADR 0016). A pinned version keeps serving that run whatever state it moves to; a run never moves to a newer version.
- **Delete** is drawn from Archived but works from any state. It is refused while a default loadout, or a run that hasn't ended, references any version of the entry (`409 *_IN_USE`). Runs that ended keep the names, versions and hashes they pinned.
- **Listing states** apply to MCP server versions, from PR #21's tool listing: an edit with an unchanged target keeps the accepted listing; a new target unconfirms the secrets and clears it. "Changed tools" stops only the changed tools; the rest stay offered. When the factory MCP gateway finds the change during a run, it stores the pending listing and raises a `tool_changes` Needs you item (proposed in ADR 0018), and the run keeps its pins (ADR 0017).
- A server whose secret is removed or unconfirmed isn't offered (`SECRET_UNSET`, `SECRET_UNCONFIRMED`) until the owner sets it again; its listing state doesn't change. Archive and restore keep the listing state too.
- No duplicates: saving a skill with unchanged content returns the same version, and importing a plugin tree whose hash the plugin already has creates no version.
- Built-ins ship with each release, read-only: the new release's version becomes current and the previous one is superseded.
- Versions never change after they are stored; only the pointers and decisions around them move.

## Sources

[ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) · [ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) · [Plugins and loadouts spec](../../superpowers/specs/2026-11-29-plugins-and-loadouts-design.md) · [Factory MCP gateway spec](../../superpowers/specs/2026-11-29-factory-mcp-gateway-design.md) · [customization stores](../../../src/server/slices/loadouts/) · [L5 · Plugin install to session](l5-plugin-install-to-session.md) · [Glossary](../../../GLOSSARY.md)
