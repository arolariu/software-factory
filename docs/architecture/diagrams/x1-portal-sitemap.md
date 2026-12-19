# X1 · Portal sitemap

Which pages appear in the rail and which keep the selected repository scope?

```mermaid
flowchart LR
  Router["SvelteKit · browser routes"] --> Shell["Root layout · persistent shell"]
  Shell --> Work["Work · optional ?repo="]
  Work --> O["Overview · /overview"]
  Work --> R["Runs · /runs"]
  Work --> I["Issues · /issues"]
  Work --> P["Pull requests · /pull-requests"]
  Work --> A["Insights · /insights · export summary or loaded runs"]
  R --> Detail["Run · /runs/:runId"]
  O & I & P & A --> Detail
  Detail --> Ledger["Overview (default) · Pieces · Plan · Files · Sessions · Activity · Cost"]
  Shell --> Shortcuts["Keyboard shortcuts · dialog"]
  Shell --> Factory["Factory · unscoped"]
  Factory --> Info["Information · /information · optional record and short"]
  Factory --> Jobs["Jobs · /jobs"]
  Factory --> Agents["Agents · /settings/agents"]
  Factory --> Plugins["Plugins · /plugins"]
  Factory --> Skills["Skills · /settings/skills"]
  Factory --> MCP["MCP servers · /settings/mcp-servers"]
  Factory --> Runner["Runners · /settings/runners"]
  Factory --> Settings["Settings · /settings"]
  Settings --> Recovery["Retry unavailable reads without starting authorization"]
  Settings --> Connections["Connections"]
  Settings --> Phases["Agentic Runs · Planner / Implementer / Reviewer / Merger"]
  Settings --> Managed["Managed Runtimes · GitHub / Factory / BYOC"]
  Managed --> Relay["BYOC setup"]
  Runner --> Relay
  Shell --> Other["Other entry points"]
  Other --> Sessions["Active Sessions · /active-sessions"]
  Other --> Bench["/connections · optional connection ID and view"]
  Bench --> Views["issues or tasks · pull-requests · runs"]
  Other --> Missing["Unknown portal page · local fallback"]
```

The [route tree](../../../src/web/routes/) loads each page's slice under one layout.
The [alias hook](../../../src/web/hooks.ts) maps `/` to Overview, `/statistics` to
Insights, `/setup` and `/settings/{factory,copilot,repository}` to Settings, and
`/settings/{jobs,plugins}` to their top-level pages. `/connections/:id/tasks`
selects Issues. These are not extra rail entries. The old crew and compute
fragments open the matching section; shortcut fragments open the rail dialog.
Run links can select a tab by fragment and keep the originating queue's scope
on its history entry. Back to a run URL without a fragment restores Overview.
Unrelated fragments such as `#workspace` leave the selected tab unchanged.
Selecting Settings in the rail from a Settings tab re-enters the page and
asks before discarding unsaved edits. Switching tabs alone keeps those edits.
Information links can select a published topic, for
example `/information?record=byoc-plan&short=1#information-report`. Searches,
drafts, queue filters and selected file paths stay in memory. Kit may save numeric
scroll offsets and history bookkeeping in tab storage. Both sign-out
controls and user-initiated scope changes on scoped pages consult the active
editor's leave guard before changing the session or scope. Revoked access does
not wait for confirmation. See [AppShell](../../../src/web/shell/AppShell.svelte),
[ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md) and
[ADR 0035](../../adr/0035-serve-a-static-sveltekit-portal-from-fastify.md).
