# Software Factory

Software Factory connects a requester's repositories and coordinates GitHub Copilot agents that work on their issues, so the requester decides on plans and pull requests instead of doing the work.

## Runs

**Run**:
One parent issue worked on by a team of Copilot agents, from a plan to draft pull requests, owned by one requester.
_Avoid_: Task (the earlier single-session unit), job, swarm

**Plan revision**:
One validated proposal that splits a run's issue into pieces, with their dependencies and acceptance checks.
_Avoid_: Spec, proposal

**Piece**:
One approved unit of a run's plan, filed as a sub-issue of the parent issue and delivered as one draft pull request.
_Avoid_: Subtask, chunk, work package

**Session**:
One Copilot agent working for a run in a single role, on GitHub-hosted compute or, in BYOC, on a runner.
_Avoid_: Agent task (GitHub's API term), worker, job

**Planner**:
The session role that proposes a run's plan without changing code.

**Implementer**:
The session role that delivers one piece as a draft pull request.

**Reviewer**:
The session role that checks one pull request, using a model from a different family than the implementer's when the account has one.
_Avoid_: Auditor, checker

**Review round**:
One reviewer verdict on one head revision of a piece's pull request, plus the follow-up it triggers.

**Work mode**:
How a run's work gets done, chosen per run: **GitHub-managed** or **factory-managed** implementation on GitHub-hosted Copilot, or **BYOC**, where a runner runs every session.
_Avoid_: Implementer mode, mode A, mode B

**GitHub-managed**:
The work mode in which the factory works through GitHub's Copilot API: it assigns sub-issues to Copilot and steers the work with `@copilot` mentions, while GitHub manages the sessions.
_Avoid_: GitHub assignment, native mode

**Factory-managed**:
The work mode in which the factory creates and manages Copilot cloud sessions itself.
_Avoid_: Factory sessions, live mode

**BYOC**:
Bring your own compute: the work mode in which a runner on the requester's own computer runs all of a run's sessions, each in its own session container with its loadout. It works for any git repository.
_Avoid_: Self-hosted mode, runner mode

## People

**Requester**:
The signed-in person who starts a run, decides on its plan, and owns every write the run makes.
_Avoid_: User, owner (an instance owner is a different role)

**Instance owner**:
The requester who claimed an instance at setup and the only person who can change its settings. In the proof of concept, the instance's only requester.
_Avoid_: Admin, owner (alone)

**Operator**:
The person who runs an instance's host or desktop install: deploys it, issues its one-time setup code, and keeps its backups and vault key.
_Avoid_: Admin, sysadmin

## Instances and access

**Instance**:
One installation of Software Factory, with its own data directory and one instance owner.
_Avoid_: Deployment, server, tenant

**Connection**:
A requester's authorized link to one GitHub repository; the factory reads and writes that repository only through it, as the requester.
_Avoid_: Tab, integration, repo link

**Sync**:
The requester's explicit update of a connection's issues and pull requests from GitHub into the factory.
_Avoid_: Refresh (re-reading what the factory already stored), import

**Grant**:
A delegation the requester gave the instance's GitHub App for one purpose: signing in, a connection, or Copilot.
_Avoid_: Token, credential, PAT

## Skills and tools

**Skill**:
A named set of instructions in the Agent Skills format, a `SKILL.md` with optional files, kept and versioned in the instance's skill store.
_Avoid_: Playbook, prompt pack

**MCP server**:
A versioned definition, kept in the instance's MCP server store, of how to start or reach one Model Context Protocol server, with its secrets and the tools it exposes.
_Avoid_: MCP connection (a connection is a repository link), connector, integration

**Built-in**:
A skill or MCP server that ships with a release of Software Factory, read-only and versioned by release.
_Avoid_: System skill, default skill

**Loadout**:
The skills and tools one role receives in a run, pinned to exact versions when the run starts and never changed afterwards. A requester's default loadouts are where each run's loadouts start.
_Avoid_: Capability set, toolkit, bundle, selection

## Layers

**Coordination layer**:
The factory's part of a run: decisions, evidence, receipts and measured cost. It never runs repository code.

**Execution layer**:
Where sessions run and where their branches and pull requests live: GitHub-hosted Copilot compute or, in BYOC, a runner on the requester's own compute, plus the repository.
_Avoid_: Compute layer

**Runner**:
A program Software Factory ships, written in Rust, that a requester installs on their own computer and pairs with one instance. It runs that requester's BYOC sessions, each in its own session container.
_Avoid_: Worker, agent host

## Runners

**Session container**:
The container in which one BYOC session runs: the Copilot runtime, the session's checkout and its loadout, and nothing else from the host.
_Avoid_: Sandbox, VM, worker

**Parked session**:
A BYOC session between turns, or one that has waited 10 minutes for an answer. Its container is gone, and its checkout and Copilot home stay on the runner. A follow-up or an answer resumes it in a new container.
_Avoid_: Idle session, suspended session

**Runner link**:
The one connection between a runner and its instance, authenticated by both their keys. Everything between them travels over it.
_Avoid_: Tunnel, channel, socket

**Pairing**:
Binding a runner's key to a requester on an instance, with a single-use ticket from Settings.
_Avoid_: Registration, enrollment

**Gateway**:
The factory's own program that accepts runner links and hands each to the factory server on loopback.
_Avoid_: Proxy, broker

**Relay**:
A server that forwards a runner link's encrypted traffic when the runner and its instance can't reach each other directly. It can't read what it forwards.
_Avoid_: Tunnel server, gateway

**Lease**:
The factory's grant of one session to one runner, renewed by the runner's heartbeats. Its epoch grows each time it's granted again.
_Avoid_: Claim, job, assignment

**BYOC grant**:
A Copilot grant of the instance's GitHub App that only one runner uses. The factory rotates it whenever none of that runner's sessions is running, when a run on it stops, and when it's unpaired.
_Avoid_: Runner token
