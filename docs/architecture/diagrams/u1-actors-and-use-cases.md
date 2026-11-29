# U1 · Actors and use cases

**Question it answers:** who does what with Software Factory, and which outside systems take part in each use case?

```mermaid
flowchart LR
  owner(("Owner"))
  operator(("Operator"))

  subgraph sf["Software Factory"]
    subgraph access["Access"]
      ucClaim(["Claim the instance"])
      ucSignIn(["Sign in with GitHub"])
      ucGrants(["Grant repository and Copilot access"])
    end
    subgraph repos["Repositories"]
      ucConnect(["Connect a repository"])
      ucSync(["Sync work items and pull requests"])
      ucTriage(["Triage issues and pull requests"])
    end
    subgraph items["Work items"]
      ucDraft(["Draft a work item with Copilot"])
      ucPublish(["Publish the work item"])
    end
    subgraph runs["Runs"]
      ucStart(["Start a run on a runtime"])
      ucApprove(["Approve or revise a plan"])
      ucTalk(["Answer or steer an agent"])
      ucStop(["Stop or retry a run"])
      ucFollow(["Follow progress and usage"])
    end
    subgraph custom["Customizations"]
      ucSkills(["Manage skills"])
      ucPlugins(["Install and update plugins"])
      ucMcp(["Configure MCP servers and secrets"])
      ucLoadout(["Choose a run's loadout"])
    end
    subgraph runnersArea["Runners"]
      ucPair(["Pair a runner"])
      ucWatch(["Watch or unpair runners"])
    end
  end

  github{{"GitHub<br/>incl. Copilot cloud agent<br/>and Copilot code review"}}
  ado{{"Azure DevOps"}}
  runnerActor{{"BYOC runner"}}
  mcpActor{{"MCP servers"}}

  operator --- ucClaim
  owner --- access
  owner --- repos
  owner --- items
  owner --- runs
  owner --- custom
  owner --- runnersArea

  ucSignIn --- github
  ucConnect --- github
  ucConnect --- ado
  ucSync --- github
  ucSync --- ado
  ucPublish --- github
  ucPublish --- ado
  ucStart --- github
  ucStart --- runnerActor
  ucTalk --- runnerActor
  ucLoadout --- runnerActor
  ucPair --- runnerActor
  ucMcp --- mcpActor

  classDef human fill:#08427b,stroke:#052e56,color:#ffffff
  classDef usecase fill:#dbe9f6,stroke:#1168bd,color:#0b2540
  classDef systemActor fill:#6b6b6b,stroke:#4d4d4d,color:#ffffff
  class owner,operator human
  class ucClaim,ucSignIn,ucGrants,ucConnect,ucSync,ucTriage,ucDraft,ucPublish,ucStart,ucApprove,ucTalk,ucStop,ucFollow,ucSkills,ucPlugins,ucMcp,ucLoadout,ucPair,ucWatch usecase
  class github,ado,runnerActor,mcpActor systemActor
```

## Legend

| Look | Meaning |
|---|---|
| Dark blue circle | Person |
| Light blue pill | Use case |
| Grey hexagon | System that takes part |
| Line to a group | The owner takes part in every use case of that group |

## Actors

| Actor | Kind | Goals |
|---|---|---|
| Owner | Person | Get work items resolved with the least effort: decide on plans and pull requests, not write the code |
| Operator | Person (a hat, usually the owner) | Install and keep the instance running: setup code, backups, vault key |
| GitHub | Platform | Identity, repositories, issues, pull requests, the Copilot cloud agent and Copilot code review |
| Azure DevOps | Platform | Repositories, work items, pull requests |
| BYOC runner | System | Run BYOC sessions; relay agents' questions and tool calls to the factory |
| MCP servers | Systems | Serve the tools that BYOC sessions call through the factory gateway |

The team doesn't appear: it works on the platforms and never opens the portal.

## Which runtime serves which use case

| Use case | GitHub-managed | Factory-managed | BYOC |
|---|---|---|---|
| Draft a work item with Copilot | — | Always | — |
| Start a run | GitHub repositories | GitHub and Azure DevOps | GitHub and Azure DevOps |
| Approve or revise a plan | On the plan PR | — (no plan phase) | Plan revisions |
| Answer or steer an agent | Through the run's PR | In the session | Over the runner link |
| Choose a run's loadout | — | — | Yes |

## Out of scope today

Taken from the existing specs; changing any of them needs an ADR: other users and roles; automatic merges; runs started by labels, schedules or webhooks; runs across repositories; GitHub Enterprise Server; transcripts or a live terminal view of sessions.

## Sources

[ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) · [Runtime capability matrix](../runtime-capability-matrix.md)
