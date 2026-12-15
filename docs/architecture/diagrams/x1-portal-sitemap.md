# X1 · Portal sitemap

Which pages appear in the rail and which keep the selected repository scope?

```mermaid
flowchart LR
  Shell["Portal"] --> Work["Work · optional ?repo="]
  Work --> O["Overview · /overview"]
  Work --> R["Runs · /runs"]
  Work --> I["Issues · /issues"]
  Work --> P["Pull requests · /pull-requests"]
  Work --> A["Insights · /insights"]
  R --> Detail["Run · /runs/:runId"]
  Shell --> Factory["Factory · unscoped"]
  Factory --> Info["Information · /information"]
  Factory --> Jobs["Jobs · /jobs"]
  Factory --> Agents["Agents · /settings/agents"]
  Factory --> Plugins["Plugins · /plugins"]
  Factory --> Skills["Skills · /settings/skills"]
  Factory --> MCP["MCP servers · /settings/mcp-servers"]
  Factory --> Runner["Runners · /settings/runners"]
  Factory --> Settings["Settings · /settings"]
```

`/` selects Overview. `/setup` opens Settings. The [router](../../../src/web/shell/routes.ts)
also handles `/statistics`, `/active-sessions`, connection workbench deep links and
settings aliases. They are not extra rail entries. See [AppShell](../../../src/web/AppShell.svelte)
and [ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md).
