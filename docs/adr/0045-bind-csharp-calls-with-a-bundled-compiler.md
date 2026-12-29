---
status: proposed
date: 2026-12-29
supersedes: []
superseded_by: []
amends: ["0003 child processes"]
amended_by: []
---

# The server binds C# calls with a bundled offline compiler

The factory server starts a short-lived, self-contained Roslyn helper for
repository indexing. It asks only about approved source and accepts only
compiler-proven links. Neither the portal nor the desktop shell runs a compiler.

## Context

[ADR 0043](0043-repository-information-branch.md) limits the information branch to
approved, reproducible evidence. A method name alone cannot distinguish overloads,
aliases or shadowing. [ADR 0003](0003-backend-one-node-process-fastify-modular-monolith.md)
limits server children and keeps authority in one Node process.
[ADR 0039](0039-the-server-drives-the-desktop-app.md) gives the page no native permissions.

## Decision

1. The server MAY start one bundled compiler child per indexing job that needs
   C# binding. It MUST control the executable, working directory, environment,
   pipes, input and output limits, memory budget, deadline and cancellation.
   It MUST NOT delegate credentials, network access or repository operations.
2. The child MUST use only approved, screened text in memory and fixed metadata
   from its own release. It MUST NOT discover or evaluate projects, restore,
   build, emit, load repository dependencies, analyzers or extensions, or run
   submitted code. It MUST NOT return source or diagnostics.
3. A call MUST identify a single approved declaration by location or remain
   unresolved. The server MUST reject failed, incomplete or incompatible
   compiler responses rather than fall back to guesses.
4. Releases MUST pin the compiler, build toolchain and runtime, carry their
   notices, and exercise the self-contained package on the target. Index
   compatibility MUST include the compiler environment.

## Considered options

- **Bundled compiler child.** Chosen. No system .NET requirement or long-lived service.
- **Host language server or project build.** Rejected. Machine-dependent inputs
  and execution of untrusted build logic are outside the indexing boundary.
- **Syntax matching.** Rejected. It cannot establish overload resolution.

## Consequences

- **Good:** One server still owns the job, data and publication. The compiler
  needs neither a checkout nor a token.
- **Cost:** Larger per-platform packages, an additional build toolchain and
  lower recall where project context or dependencies are unavailable. A child
  running as the factory user is not an OS sandbox.
- **Follow-ups:** Keep release checks, the [threat model](../architecture/threat-model.md)
  and [index guide](../architecture/README.md#repository-information) current with
  the compiler in [#210](https://github.com/arolariu/software-factory/issues/210).
