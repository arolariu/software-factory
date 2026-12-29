---
status: accepted
date: 2026-11-28
supersedes: []
superseded_by: []
amends: []
amended_by: ["0032", "0045"]
---

# Backend: one Node.js process running a Fastify modular monolith

The factory server is one Node.js 24 process written in strict TypeScript.

- Fastify 5 serves the portal, the JSON API and the provider callbacks.
- The domain lives in modules inside that process.
- A durable, in-process operation loop carries out every external effect.
- The only process the server starts itself is the Copilot SDK runtime, which it runs as a child when it needs one.

**Why one process.** The factory coordinates work rather than executing it: GitHub-hosted Copilot runs the agents ([ADR 0001](https://github.com/arolariu/software-factory/blob/59739383e9ee037070380f1a4a4a7dbc7623c9e7/docs/adr/0001-github-runs-github-managed-or-factory-managed.md)). So the server's job is identity, decisions, evidence and recovery for a single instance. Splitting that into an API, workers and a queue would add deployment units and credential hand-offs long before there is load to spread.

**Why Node.js and TypeScript.** The Copilot SDK is a Node package. One language across the server, the portal and the wire schemas means no type is ever copied by hand from one side to the other.

The decision covers:

- **Runtime.**
  - Node.js 24 LTS and npm, both pinned exactly.
  - ES modules and strict TypeScript, including `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`.
  - Every dependency is pinned and installed from the approved feed. The [dependency baseline](../../package.json) decides what gets added.
- **HTTP edge.** Fastify:
  - validates every request and response against the TypeBox schemas shared with the portal, and rejects unknown fields;
  - resolves the requester from the session cookie;
  - checks Origin and CSRF on unsafe requests;
  - answers errors with stable problem codes.

  Routes never see SQL or provider objects.
- **Modules.** Identity, management, repositories, tasks (which runs will succeed), and persistence.
  - A pure `buildApp` function composes them, separately from process start-up, so tests inject requests into the real composition.
  - Each provider or runtime variation sits behind a narrow interface, with a real adapter and a test adapter.
- **Provider calls.** Plain `fetch` against GitHub's REST and GraphQL APIs with the requester's delegated token. There's no GitHub client library in the baseline.
- **Operation loop.** A command that changes anything outside the process is first accepted durably, with `202` and a `Location`. An in-process loop then claims it and runs it:
  1. reserve the effect;
  2. mark it in flight;
  3. act;
  4. confirm by provider evidence.

  An uncertain outcome becomes needs recovery, never a blind retry. There's no queue service, broker or cache.
- **Copilot SDK runtime.**
  - The server starts the SDK's runtime, the Copilot CLI, as a child process that speaks JSON-RPC over stdio.
  - The runtime gets a fresh temporary directory, a minimal environment and only the requester's Copilot grant. It never runs as a logged-in CLI user.
  - Today it lives for one use: a catalog or quota check, or one trial dispatch.
  - For runs (planned), one runtime per Copilot account stays up while that account has active factory-managed sessions. The server restarts it if it crashes and stops it on shutdown.
- **Lifecycle.**
  - On start-up, the server validates its configuration, takes the data-directory lock, and opens and migrates SQLite. Only then does it listen.
  - On `SIGTERM`, it reports unready, stops claiming work, drains within a deadline, and closes SQLite. Long-lived connections, such as the event streams ADR 0005 proposes, must end when draining starts.
  - Shutting down never stops GitHub-hosted sessions.

## Considered options

- **An API plus separate workers and a queue.**
  - For: independent scaling and failure isolation.
  - Against: more deployment units, tokens handed between processes, and recovery spread across them. An instance with a single requester doesn't need that.
  - Rejected for now. The operation loop's interface keeps the option open.
- **Go or .NET for the API, with a Node worker for the SDK.**
  - For: strong runtimes.
  - Against: two languages, two toolchains, and wire types copied by hand between them.
  - Rejected.
- **NestJS, or a full-stack framework's server.**
  - For: more structure.
  - Against: heavy abstractions over a small surface. Fastify's schema-first routes and plugin encapsulation are enough.
  - Rejected.
- **Express.**
  - For: familiarity.
  - Against: no built-in schema validation or serialization.
  - Rejected.
- **The SDK runtime in-process, over its native interface.**
  - For: no child process to manage.
  - Against: the SDK marks this mode experimental, and a runtime crash would take the server down with it.
  - Rejected.
- **Running agents on the factory host.**
  - For: full control.
  - Against: the factory would own sandboxing, worker lifecycle and recovery for repository code.
  - Rejected for GitHub in ADR 0001. Azure DevOps is a later, separate decision.

## Consequences

- **One process per data directory.** An instance is as available as one process on one host. Upgrades stop the old process before starting the new one.
- **Only the server** holds tokens, talks to providers and decides state.
- **The operation loop must stay restart-safe.** Every new effect type needs its reconciliation rule before it is enabled.
- **The server supervises its SDK runtime children:** their readiness, crashes and stops, and the disk use of their temporary directories.
- **Scaling** means a bigger host, or another instance with its own data directory. It doesn't mean replicas of one instance.

## Amendments

- 2026-12-14, implementation reference: [ADR 0037](0037-two-execution-runtimes.md)
  replaced the original GitHub-only execution assumption. See the [current module map](../architecture/README.md#building-blocks),
  [portal routes](../../src/server/core/composition/portal-routes.ts), [container image](../../Containerfile) and
  [process diagram](../architecture/diagrams/c2-containers.md)
  for the server's current responsibilities and child processes.
- 2026-12-16: Proposed [ADR 0032](0032-vertical-slice-architecture-across-shared-server-and-web.md)
  reorganizes the in-process Fastify monolith into `src/server/core/` (HTTP, persistence,
  security, telemetry and `composition/`) and `src/server/slices/<slice>/` vertical slices
  with automated dependency and file-size enforcement.
- 2026-12-24, matching the code:
  - **Operation loop.** Sync, starting a run, plan decisions, run actions, Stop and brainstorm
    commands answer `202` with a `Location`. Creating and editing GitHub issues, attachments,
    artifact branch setup, job runs, takeovers and merges write inside the request. A plain new
    issue has no reserved effect.
  - **Copilot SDK runtime.** Each factory-managed turn starts its own runtime in a fresh home and
    stops it afterwards ([turn runner](../../src/server/slices/runs/runtimes/factory-managed/sessions/turn-runner.ts)).
    The development trials are gone.
  - The server also starts `git`.
- 2026-12-29: Proposed [ADR 0045](0045-bind-csharp-calls-with-a-bundled-compiler.md)
  adds a server-supervised offline compiler child for C# repository indexing.
