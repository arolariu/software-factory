---
status: accepted
date: 2026-11-29
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Record decisions as short ADRs and draw diagrams as code

Every decision that shapes how Software Factory is built is written as an architecture decision record (ADR) in `docs/adr/`, before or together with the code it governs. Diagrams that people or agents edit are Mermaid text inside Markdown; Excalidraw is kept only for overview art. This record fixes the ADR format, its lifecycle, which document wins when two disagree, and the rules coding agents follow.

## Context

- Software Factory is built by its owner together with many coding agents. An agent starts each task without the conversations behind a decision, so the repository has to carry the decisions, the vocabulary and the pictures.
- On 29 November 2026 the repository had nine ADRs (0001–0009) spread over four unmerged branches, two different migrations both numbered 011 (PRs #21 and #22), four diagram sets drawn only in Excalidraw (one file is 640 KB of JSON), and documents that contradicted each other. Examples: runs "gated until its proof passes" in #17 but on by default in #22; BYOC sessions in microVMs in ADR 0006 but in containers in ADR 0007; BYOC "works for any git repository" in the glossary but GitHub-only in the BYOC spec.
- Specs, plans and research already follow a dated convention in `docs/superpowers/{specs,plans,research}/`. It works and stays.

## Decision

### When to write an ADR

1. Write an ADR when a choice is expensive to reverse (data shape, protocol, trust boundary, dependency, runtime), changes what an agent or a runtime may do, or settles a contradiction between documents.
2. Everything else is a spec (`docs/superpowers/specs/YYYY-MM-DD-topic-design.md`) or a plan (`docs/superpowers/plans/YYYY-MM-DD-topic.md`). An ADR links the specs that detail it; a spec names the ADRs it implements.

### Format

3. File name: `docs/adr/NNNN-the-decision-in-a-few-words.md`. Four digits. A number is never reused and never changes after merge.
4. Front matter: `status`, `date`, `supersedes`, `superseded_by`, `amends`, `amended_by`, as in the [template](template.md).
5. The H1 states the decision as a sentence. The first paragraph gives the decision in two to five sentences, in the present tense, so a reader who stops there knows what was decided.
6. Sections, in this order: Context, Decision, Considered options, Consequences; then, when needed, Diagrams, Amendments and References.
7. Rules inside Decision are numbered and use MUST, MUST NOT, SHOULD and MAY in capitals, as in RFC 2119. Lower-case text explains; it doesn't bind.
8. Terms come from [GLOSSARY.md](../../GLOSSARY.md). An ADR that introduces a term adds it to the glossary in the same PR.
9. One or two pages. Detail belongs in specs.

### Lifecycle

| Status | Meaning |
|---|---|
| `proposed` | Written and open for the owner's decision. Guidance, not law. |
| `accepted` | The owner decided. Code MUST follow it. |
| `superseded` | A later ADR replaces it; `superseded_by` names that ADR. |
| `deprecated` | It no longer applies and nothing replaces it. |
| `rejected` | Considered and declined; kept for the record. |

10. Only the owner moves an ADR to `accepted`, `deprecated` or `rejected`, in the PR or in writing that the PR quotes.
11. The Decision section of an accepted ADR is frozen. It changes in one of two ways:
    - **Amendment**: the direction stands but the scope or a detail changes. Append a dated entry under "Amendments" in the same file. For a large change, write a new ADR with `amends: ["NNNN point n"]` and add it to `amended_by` on the original.
    - **Supersession**: the direction changes. Write a new ADR with `supersedes`, and in the same PR set the old ADR's `status: superseded` and `superseded_by`.
12. Numbers are reserved in the [index](README.md). A planned ADR uses its reserved number. A new topic takes the next free number and adds its row to the index in the same PR. If two open PRs take the same number, the one merged second renumbers before it merges.
13. Every PR that adds or changes an ADR updates the index in the same PR.

### Which document wins

14. An accepted ADR beats any spec, plan, diagram, README or glossary entry that contradicts it.
15. A later accepted ADR beats an earlier one on the same point, even before the earlier one is marked superseded.
16. A proposed ADR loses to an accepted one. It beats specs and plans only when the owner says so.
17. Code that contradicts an accepted ADR is a defect: fix the code, or supersede the ADR first. Never change both silently.
18. If two accepted ADRs conflict and neither names the other, stop and raise it with the owner in an issue labelled `adr-conflict`. Don't pick one.

### Rules for coding agents

19. Before changing code, read the ADR index and every ADR your change touches.
20. Name the ADRs your PR implements or touches in its description, for example `Implements ADR 0013`.
21. Don't edit the Decision section of an accepted ADR. Status lines, links and Amendments only.
22. When your change needs a decision nobody has made, add a `proposed` ADR to the PR and say so at the top of the PR description. Don't hide decisions in code.

### Diagrams as code

23. Diagrams that people or agents edit are Mermaid blocks in Markdown, so they render on GitHub, diff line by line and are reviewed like code.
24. One diagram per file in `docs/architecture/diagrams/`, named `<id>-<slug>.md`. ID prefixes: `C` C4 structure, `D` deployment, `U` actors and use cases, `S` sequences, `L` swimlanes, `M` state machines, `E` data, `T` trust, `X` navigation. The [diagram index](../architecture/diagrams/README.md) lists every diagram, drafted or planned.
25. Each diagram file holds a title, one sentence on the question it answers, the Mermaid block, a legend whenever colour or line style carries meaning, notes on what is open, and the ADRs and specs it illustrates.
26. C4 views are Mermaid flowcharts with C4 colours. Mermaid's own `C4Context` syntax is not used: Mermaid marks it experimental, and its automatic layout overlaps labels.
27. Parts that are not built yet have a dashed border or a dotted line, and the legend says "planned".
28. An ADR MAY embed one small diagram that explains only that decision. A diagram used in more than one place lives in `diagrams/` and is linked, never copied.
29. Excalidraw is overview art only (`docs/architecture/<area>/*.excalidraw` with PNG exports). It is never the only source of a fact. When an Excalidraw frame and a Mermaid diagram disagree, the Mermaid diagram wins and the frame is redrawn or retired.

## Considered options

- **Decisions inside specs only.** Rejected: specs are long and mix decisions with design detail, so agents miss the decision and later specs contradict earlier ones without saying so.
- **Full MADR, with decision drivers and pros and cons per option.** Not the default: heavy for a one-owner project. The template keeps MADR's order; an ADR MAY add drivers when the trade-off is close.
- **Excalidraw as the diagram source.** Rejected for anything agents edit: large JSON, unbound arrows, unreadable diffs.
- **Mermaid `C4Context` and `C4Container`.** Rejected: experimental, poor layout.
- **PlantUML or Structurizr DSL.** Rejected: GitHub doesn't render them without a build step.

## Consequences

- Reviewers, human or Copilot code review, get a fixed reference for every change in behaviour.
- ADRs 0001–0009 take this front matter the next time they are edited; their content stays.
- The Excalidraw sets (`software-factory`, `github-team-runs`, `skill-and-mcp-stores`, `byoc-runner`) become overview art. Facts in them that still matter are redrawn in Mermaid during Waves 1–3, and the diagram index tracks which.
- Agents get a stop rule (rule 18) instead of guessing between conflicting documents.

## Amendments

- 2026-12-24: `docs/superpowers/research/` and the Excalidraw files are gone. Both are in git
  history. Mermaid is the only diagram source, so the diagram index tracks no Excalidraw sets.
- 2026-12-24, owner request ("remove what has been superseded and consolidate all files"): a
  superseded or deprecated record leaves this folder once the register's [Retired](README.md#retired)
  table holds its number, what it proposed, its replacement and a link to its full text in git
  history. Rule 3 stands: a number is never reused. Records in force can keep naming a retired number
  in their text and front matter.
- 2026-12-25, owner request ("remove all superpowers/ and translate them into proper ADRs where
  needed"): `docs/superpowers/` is gone, so rules 2 and 9 and the Context bullet about it now read
  as follows. A decision belongs in an ADR, and a design the owner has not decided is a `proposed`
  ADR. What implementers need beyond a decision belongs in the guide for that part of the system,
  under `docs/architecture/` or `docs/`. A plan is not kept: the pull request that ships the work
  replaces it, and open work stays in the ADR's follow-ups or in an issue. An ADR that was detailed
  by a design links the design's full text in git history, as the register's Retired table does.

## References

- [ADR index](README.md) · [Template](template.md) · [Diagram index](../architecture/diagrams/README.md) · [Glossary](../../GLOSSARY.md)
- MADR, Markdown Architectural Decision Records (adr.github.io/madr): the source of the template's section order.
- RFC 2119: requirement keywords.
