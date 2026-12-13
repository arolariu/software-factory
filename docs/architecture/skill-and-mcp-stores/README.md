# Skill and MCP server stores: diagrams

These diagrams show how the factory keeps skills and MCP servers, and how they will reach agents through BYOC runners. Every element carries its status:

| Status | Meaning | How it's drawn |
| --- | --- | --- |
| **Built** | Exists on `main`. | Solid border. |
| **Planned** | Designed in the [team runs design](../../superpowers/specs/2026-11-28-github-team-runs-design.md), not built yet. | Dashed border; the title ends in "[planned]". |
| **Deferred** | Waits for the runner, which has its own design. | Gray, with a dashed border; the title ends in "[deferred]". |

The decision behind the diagrams is recorded in [ADR 0006](../../adr/0006-skills-and-mcp-servers-reach-agents-through-byoc-runners.md), and the Built elements implement the [stores design](../../superpowers/specs/2026-11-28-skill-and-mcp-server-stores-design.md). The [whole-system diagrams](../software-factory/README.md) show the factory these stores live in, and [GitHub team runs](../github-team-runs/README.md) shows the two GitHub-hosted work modes.

The release skills are `factory-planner`, `factory-implementer`, `factory-reviewer` and `factory-merger`. Factory skills reach BYOC sessions only. The optional merger skill can be selected in an implementer loadout and is suitable for a future BYOC resolver; BYOC runs and resolver loadout delivery are not yet implemented. It adds no loadout role and does not merge automatically. The owner controls the final merge.

The editable source is [`skill-and-mcp-stores-c4.excalidraw`](skill-and-mcp-stores-c4.excalidraw), which the Excalidraw extension for VS Code opens directly. Each PNG renders one frame of that file, so update the PNGs whenever you change the source.

## 1. System context

- **The people:** the instance owner, who edits the stores, and the requester, who sets default loadouts.
- **Software Factory,** which keeps the stores and lists remote servers' tools.
- **Remote MCP servers,** GitHub-hosted Copilot and git repositories.
- **The BYOC runner** (deferred), the stores' only consumer.

![System context](01-system-context.png)

## 2. Containers

- **Inside one instance:**
  - the portal, which gains the store screens;
  - the factory server, which gains the capability stores;
  - the built-ins;
  - the two SQLite files;
  - the runner API (deferred).
- **Remote MCP servers,** reached only for tool listing.
- **BYOC compute** (deferred): the runner and one microVM per session.

![Containers](02-containers.png)

## 3. Store components

The capability stores' components:

1. the HTTP routes;
2. the skill store, the MCP server store and default loadouts;
3. skill files, MCP definitions and the built-ins;
4. tool listing, the network guard, and the owner check and audit;
5. the two SQLite files.

![Store components](03-store-components.png)

## 4. Data: tables and the vault

- **`factory.sqlite`:** the tables from migration `011`, including the triggers that keep versions unchangeable.
- **`credentials.sqlite`:** secret values, each bound to its server and name.

![Data: tables and the vault](04-data-tables-and-the-vault.png)

## 5. Versions, targets and secrets

One server through three versions:

1. it's imported, and its literal header becomes a secret;
2. an edit keeps the target, so nothing needs review;
3. a new URL holds back the secret and tools until the instance owner reviews them.

![Versions, targets and secrets](05-versions-targets-and-secrets.png)

## 6. Tool listing and acceptance

A swimlane from **List tools** to an accepted listing. It covers the owner check, the network guard, `initialize` and `tools/list`, hashing, and the instance owner's review.

![Tool listing and acceptance](06-tool-listing-and-acceptance.png)

## 7. Default loadouts and resolution

- **Each role's default loadout,** with its required tools.
- **Resolution** to exact versions and hashes.
- **The preview** in Settings: ready, or blocked with named problems.
- **The start of a BYOC run** (deferred), which pins the result.

![Default loadouts and resolution](07-default-loadouts-and-resolution.png)

## 8. What reaches agents

- **What each work mode receives:** nothing from the stores in either GitHub-hosted work mode, and each role's loadout in BYOC.
- **What each zone may hold,** what crosses between zones, and what never happens.

![What reaches agents](08-what-reaches-agents.png)
