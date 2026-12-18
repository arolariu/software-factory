---
status: proposed
date: 2026-12-18
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Author issue-run instructions in POML and ship Markdown

The factory uses Prompt Orchestration Markup Language (POML) to author
the instructions it supplies for issue runs. A build tool renders reusable
sections and native agent packages. The runtime adapters add the facts of
each pass without interpreting templates.

## Context

The three runtimes share plan and verdict requirements but differ in their
tools and who publishes changes. Today two sets of TypeScript builders
describe those requirements, the local packages restate them and BYOC
substitutes or rewrites skill documents. A changed instruction can disagree
with another instruction in the same turn.

POML renders structured prose, but its reader can also evaluate expressions
and access files. Neither an issue nor a customization is trusted build input.
The factory already knows how to check structured outputs, fence data,
neutralize GitHub text and enforce transport limits.

## Decision

1. Factory-authored pass instructions, bundled agents, rules and skills MUST
   share versioned POML sources. The renderer MUST be an exactly pinned
   development dependency. Only a closed, static subset of the language
   MAY be used. Generation MUST work offline with tracing disabled.
2. Generated Markdown and typed sections MUST be committed for review and
   source execution. Diagnostics and builds MUST reject drift or invalid
   input without rewriting files or printing their contents.
3. Only a runtime adapter MAY choose the delivery instructions. It MUST use
   the actual capabilities for the pass. BYOC MUST pin the delivered skill
   bytes and use the same pin when preparing instructions and offering work.
4. Run facts, owner and repository text and agent responses MUST NOT enter
   the renderer. The factory MUST validate and size the complete assembled
   prompt before dispatch. Existing permissions, validators, approval and
   publication controls remain authoritative.

## Considered options

- **Build-time rendering:** selected. Reviewers can inspect all variants,
  and no renderer or template loading is needed in deployed systems.
- **Rendering each turn:** convenient for conditional phrasing, but adds a
  production dependency and a new failure path for live input.
- **Continuing with independent builders:** no build changes, but no
  single place to review a shared rule across prompts and packages.

## Consequences

- One rule can supply several outputs. Authors must regenerate them and
  review their impact together. Restore sources and outputs together on rollback.
- The renderer is pre-release. An upgrade requires a fresh offline probe,
  output comparison and checks of all affected passes. Rendering correctly
  does not establish that a model follows the instructions.
- This adds no authority, per-turn prompt archive or guarantee that an
  agent reporting a blocker prevents the runner from pushing pending edits.

## References

- [Design](../superpowers/specs/2026-12-18-poml-run-instructions-design.md)
  and [runtime comparison](../architecture/runtime-capability-matrix.md).
- [ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md),
  [ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
  and [ADR 0026](0026-owner-initiated-in-portal-pull-request-merge.md).
- [Microsoft POML v0.0.8](https://github.com/microsoft/poml/tree/v0.0.8)
  and [renderer](https://github.com/microsoft/poml/blob/v0.0.8/packages/poml/index.ts),
  checked 2026-12-18.
