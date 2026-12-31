# X1 · Portal sitemap

Which pages appear in the rail and which keep the selected repository scope?

```mermaid
flowchart LR
  Router["SvelteKit · browser routes"] --> Shell["Root layout · persistent shell"]
  Shell --> Work["Work · optional ?repo= · ?repo=* for all repositories"]
  Work --> O["Overview · /overview"]
  Work --> R["Runs · /runs"]
  Work --> I["Issues · /issues"]
  I --> New["New work item"]
  I -->|Expand Issues or choose Brainstorms| Saved["Brainstorming · /issues/brainstorming"]
  New -->|Brainstorm with AI| Setup["Inline setup · owner draft in memory"]
  Saved -->|New brainstorm| Setup
  Setup -->|Start| Brainstorm["/issues/brainstorming/:brainstormId · Message board / Work item / Recaps"]
  Saved -->|Open session| Brainstorm
  Work --> P["Pull requests · /pull-requests"]
  I --> Thread["Issue discussion · retry, refresh or read earlier comments"]
  P --> Lookup["Retry run lookup · read only"]
  I & P --> Sync["Manual sync · retry confirmed failures only"]
  Work --> A["Insights · /insights · export summary or loaded runs"]
  A --> CompareRuns["Compare two loaded runs from the same result"]
  R --> Detail["Run · /runs/:runId"]
  R -->|Review and confirm selection| Stops["Stop requests · individual outcomes"]
  Stops -->|Inspect attempt| Detail
  O -->|Next distinct run with decisions| Detail
  O & I & P & A --> Detail
  Work -->|Narrowed queue| Elsewhere["Elsewhere · waiting runs in other repositories"]
  Elsewhere -->|Open without changing scope| Detail
  Detail -->|Back to the saved list position| Elsewhere
  Elsewhere -->|Show all repositories| Work
  Detail --> Ledger["Overview (default) · Pieces · Plan · Files · Sessions · Activity · Cost"]
  Shell --> Palette["Command palette · pages, runs, repositories and actions"]
  Palette -->|Select a run| Detail
  Shell --> Shortcuts["Keyboard shortcuts dialog · current page, portal and navigation"]
  Shell --> Guide["G chord guide · current shortcut policy"]
  Shell --> Away["While you were away · changes between checks"]
  Away --> Detail
  Shell --> Banners["Banners · unconfirmed write, connection health, build update"]
  Banners --> Build["Reload when ready"]
  Banners -->|Open sign-in| Settings
  Build -->|Unsaved work| Drafts["Review drafts · dialog"]
  Drafts -->|Stay| Shell
  Drafts -->|Reload and lose drafts| Reload["Reload portal"]
  Build -->|No unsaved work| Reload
  Shell --> Factory["Factory · unscoped"]
  Factory --> Info["Information · /information · optional record and short"]
  Factory --> Repositories["Repositories · /repositories · optional ?connection="]
  Repositories --> Connect["Connect repository · GitHub.com or Classic Git"]
  Repositories --> InformationDefaults["Factory defaults · Information settings and pack storage"]
  Repositories --> Repository["Connection · Artifact branch · Local copy on GitHub.com · Information"]
  Repository -->|Review drift| Jobs
  Factory --> Jobs["Jobs · /jobs · optional ?job="]
  Jobs --> JobCompare["Compare a pinned execution with the latest"]
  Factory --> Agents["Agents · /settings/agents"]
  Factory --> Plugins["Plugins · /plugins"]
  Factory --> Skills["Skills · /settings/skills"]
  Factory --> MCP["MCP servers · /settings/mcp-servers"]
  MCP --> ReviewTools["Review changes · accept entire listing"]
  Skills --> Compare["Compare upload with latest owner version"]
  Plugins & MCP --> RemoveSecret["Confirm removal of a named server secret · dialog"]
  Factory --> Settings["Settings · /settings"]
  Settings --> Recovery["Retry unavailable reads without starting authorization"]
  Settings --> Connections["Connections · account, GitHub authorization and Copilot"]
  Connections -->|Manage repositories| Repositories
  Settings --> Phases["Agentic Runs · Planner / Implementer / Reviewer / Merger"]
  Phases --> Defaults["Review runtime and model defaults"]
  Settings --> Managed["Managed Runtimes · GitHub / Factory"]
  Settings --> Desktop["Desktop · only in the desktop app"]
  Shell --> Missing["Unknown portal page · Page not found"]
```

The [route tree](../../../src/web/routes/) loads each page's slice under one layout.
The [alias hook](../../../src/web/hooks.ts) maps `/` to Overview, `/setup` and
`/settings/{factory,copilot}` to Settings, `/settings/repository` to Repositories, and
`/settings/{jobs,plugins}` to their top-level pages. None adds a rail entry; the rail's
**Plugins** link uses `/settings/plugins`. The old crew and compute
fragments open the matching section; shortcut fragments open the rail dialog.
Run links can select a tab by fragment and keep the originating queue's scope
on its history entry. **Elsewhere** opens in place, using the same run summary
as the repository picker. Back restores the queue's filters, disclosure and
both scroll positions (page and list) from memory. The original link regains focus only if still available
and the owner hasn't moved on. Back to a run URL without a fragment restores Overview.
Unrelated fragments such as `#workspace` leave the selected tab unchanged.
Selecting Settings in the rail from a Settings tab re-enters the page and
asks before discarding unsaved edits. Switching tabs alone keeps those edits.
Repositories uses `?connection=` rather than work scope `?repo=`. Its picker
and tabs replace the current view, so Back returns to the previous page.
`#connect` opens the connection form; `#artifact-branch`, `#local-copy` and
`#information` open applicable sections. `#defaults` opens factory-wide
Information settings and pack storage, even before connecting. Stale connection links require a
fresh choice rather than showing a different repository's index.
Information links can select a published topic, for
example `/information?record=github-plan&short=1#information-report`. Searches,
ordinary drafts, queue filters and selected file paths stay in memory. The shell
saves the chosen repository in tab storage. Kit may also save numeric scroll offsets
and history bookkeeping there.
[Brainstorm boards](m3-brainstorm-states.md) are private server records, not
navigation state. The **Issues** link opens the queue. Its chevron reveals
the **Brainstorming** child without navigating. The library follows scope.
Opening a session checks its
original binding rather than retargeting it to the current filter. Direct
links and reloads do not start model work. Both sign-out controls and
user-initiated scope changes on scoped pages consult the active
editor's leave guard before changing the session or scope. Review drafts links
to affected areas without leaving a guarded edit. Revoked access does not wait
for confirmation. **Open sign-in** uses a new tab in a browser and
[the same window in the desktop app](../README.md#desktop-messages).
See [AppShell](../../../src/web/shell/AppShell.svelte),
[ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md) and
[ADR 0036](../../adr/0036-serve-a-static-sveltekit-portal-from-fastify.md).
