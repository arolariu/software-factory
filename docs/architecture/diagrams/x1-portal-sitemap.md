# X1 · Portal sitemap

**Question it answers:** which pages does the portal have, how do they link, and which ones are new beyond PR #20's control-room design?

```mermaid
flowchart LR
  setup["Setup and owner claim<br/>/setup"]

  subgraph shell["Shell on every page"]
    direction TB
    topbar["Top bar: scope picker ?repo=, search Ctrl K,<br/>live indicator, N need you pill, credits"]
    subgraph rail["Rail"]
      direction TB
      overview["Overview<br/>/"]
      runs["Runs<br/>/runs"]
      issues["Issues<br/>/issues"]
      prs["Pull requests<br/>/pull-requests"]
      insights["Insights<br/>/insights"]
    end
    subgraph factory["Rail, Factory group"]
      direction TB
      skills["Skills<br/>/settings/skills"]
      plugins["Plugins<br/>/settings/plugins"]
      mcp["MCP servers<br/>/settings/mcp-servers"]
      settings["Settings<br/>/settings"]
    end
  end

  runpage["Run page /runs/{id}<br/>stations, pinned What needs you,<br/>tabs Pieces, Plan, Sessions, Activity, Cost"]
  configure["Configure run"]
  newissue["New issue"]
  drafteditor["Draft editor<br/>/drafts/{id}"]
  connections["Settings › Connections"]
  ado["Azure DevOps organizations<br/>Sign in to Microsoft"]
  copilot["Settings › Copilot"]
  loadouts["Settings › Default loadouts"]
  runners["Settings › Runners<br/>pairing, capacity, default runner"]
  pair["Pair a runner<br/>ticket valid 10 minutes"]
  factorypg["Settings › Factory<br/>setup, GitHub App"]
  limits["Account limit, lapse window,<br/>Entra client ID, session lifetimes"]
  accountpg["Settings › Account<br/>GitHub access, sessions,<br/>shortcuts, sign out"]
  pluginreview["Plugin install and update review"]
  toolreview["Tool changes review"]

  setup --> overview
  topbar -->|"the pill: Needs you"| runs
  overview -->|"a Needs you row"| runpage
  runs --> runpage
  prs -->|"run and piece"| runpage
  issues -->|"Start run, or the gear"| configure
  configure -->|"Start run"| runpage
  issues --> newissue
  newissue -.->|"becomes a draft"| drafteditor
  issues -.->|"open drafts"| drafteditor
  drafteditor -.->|"Create"| issues
  settings --> connections
  connections -.-> ado
  settings --> copilot
  settings --> loadouts
  settings -.-> runners
  runners -.-> pair
  settings --> factorypg
  factorypg -.-> limits
  settings --> accountpg
  plugins -.-> pluginreview
  mcp -.-> toolreview

  classDef built fill:#1168bd,stroke:#0b4884,color:#ffffff
  classDef designed fill:#ffffff,stroke:#1168bd,color:#0b4884
  classDef planned fill:#ffffff,stroke:#1168bd,color:#0b4884,stroke-dasharray: 6 4
  class setup built
  class topbar,overview,runs,issues,prs,insights,skills,mcp,settings,runpage,configure,newissue,connections,copilot,loadouts,factorypg,accountpg designed
  class plugins,drafteditor,ado,runners,pair,limits,pluginreview,toolreview planned
```

## Legend

| Look | Meaning |
|---|---|
| Filled blue | On `main` today |
| White, solid blue border | Designed in [PR #20](https://github.com/arolariu/software-factory/pull/20), not built yet |
| White, dashed blue border | Planned beyond PR #20: proposed in Waves 2 and 3 |
| Solid arrow | A link in PR #20's design |
| Dotted arrow | A link to or from a planned page |
| Boxes | The shell around every page, and its rail |

## Notes

- **Which stream each page holds.** Every tab holds one stream, `GET /api/events`, which carries change notices; the run page adds `?run=<id>` for that run's events ([ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)). The notices each page re-reads on are in the [events and live updates design](../../superpowers/specs/2026-11-29-events-and-live-updates-design.md#the-portals-client).

| Page | Stream | Mainly re-reads on |
|---|---|---|
| Shell (top bar, scope picker) | Notices | `needs_you.changed`, `connection.changed`, `connection.synced` |
| Overview, Runs | Notices | `run.listed`, `needs_you.changed` |
| Run page | Notices and its run | Its run's events; `needs_you.changed`, `runner.changed` |
| Issues, New issue, Draft editor | Notices | `work_items.changed`, `run.listed`, `draft.changed`, `draft.published`, `draft.discarded` |
| Pull requests, Insights | Notices | `pull_requests.changed`, `run.listed` |
| Configure run | Notices | `run_options.changed`, `runner.changed`, `grant.changed` |
| Skills, Plugins, MCP servers, reviews, Default loadouts | Notices | `customization.changed`, `needs_you.changed` |
| Settings › Account, Runners, Connections, Copilot, Factory | Notices | `runner.changed`, `connection.changed`, `grant.changed`, `settings.changed` |
| Setup and owner claim | None | Before sign-in there is no portal session |

- **Paths.** PR #20 gives `/runs/{id}` (with anchors for pieces, sessions, events and pending items), `/settings/skills`, `/settings/mcp-servers` and `?repo=`; the [drafting design](../../superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md) gives `/drafts/{id}`. The others are proposed here. Wave 2's specs call Overview "Home" and Issues "Workbench"; this map uses PR #20's rail.
- **Planned pages and their records.** Drafts and the Draft editor ([ADR 0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md)); Azure DevOps organizations in Settings › Connections ([ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md)); Plugins, between Skills and MCP servers, with its install and update review ([ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md)); the tool changes review ([ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md)); Settings › Runners with pairing, capacity and the default runner ([ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md)); the account limit, the lapse window, the Entra client ID and the portal session lifetimes in Settings › Factory (ADRs 0019, 0015 and 0022); GitHub access and portal sessions in Settings › Account ([ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)). Settings › Factory loses PR #20's Team runs switch ([ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md)).
- **Where Needs you items open.** Plan approval, question, workflow approval, merge needed, attention and recovery: the run page's pinned item. Grant renewal: one entry per grant, with the runs waiting on it listed under it (each of those runs also pins its own run-scoped item); it leads to Settings › Account › GitHub access › **Sign in again** for the owner grant, which the account menu may link to, Settings › Runners › **Approve again** for a runner's BYOC grant, or Settings › Connections › **Sign in again** for an organization grant ([ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)). A plugin update: its review. Changed MCP tools: the tool changes review.
- **Scope.** The scope picker narrows Overview, Runs, Issues, Pull requests and Insights, never the Factory group (PR #20).
- **Not drawn:** the Ctrl K palette's destinations, dialogs such as Stop run, Move run and bulk Stop, the account menu, and `main`'s current pages (`/connections/<id>/…`, `/active-sessions`, `/statistics`, `/settings/…`), which PR #20 replaces. PR #20 doesn't design sign-in after setup.

## Sources

[PR #20, the portal control room](https://github.com/arolariu/software-factory/pull/20) · [ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) · [ADR 0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) · [ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) · [ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) · [ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) · [Events and live updates design](../../superpowers/specs/2026-11-29-events-and-live-updates-design.md) · [Plugins and loadouts design](../../superpowers/specs/2026-11-29-plugins-and-loadouts-design.md) · [Runtime contract, Portal](../../superpowers/specs/2026-11-29-runtime-contract-design.md#portal)
