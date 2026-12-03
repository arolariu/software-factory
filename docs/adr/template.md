---
status: proposed        # proposed | accepted | superseded | deprecated | rejected
date: YYYY-MM-DD        # date of the last status change
supersedes: []          # e.g. ["0001"]
superseded_by: []
amends: []              # ADRs this one changes in part, e.g. ["0005 point 5"]
amended_by: []
---

# <The decision, stated as a sentence>

<Two to five sentences: what we decided, in the present tense. A reader who stops here knows the decision.>

## Context

<The forces: the problem, the constraints, what the code and other ADRs say today. Facts with their sources. No decision here.>

## Decision

<Numbered rules using MUST, MUST NOT, SHOULD and MAY. Name components, data and actors exactly as GLOSSARY.md does.>

1. ...
2. ...

## Considered options

- **<Option>.** <What it is.> <Why it lost, or "Chosen".>

## Consequences

- **Good:** ...
- **Cost:** ...
- **Follow-ups:** the ADRs, specs, diagrams or code that must change, each with its wave or issue.

## Diagrams

<Optional. At most one small Mermaid diagram that explains only this decision. Shared diagrams live in docs/architecture/diagrams/ and are linked.>

## Amendments

<Append-only.>

- YYYY-MM-DD: <what changed and why>, <link to the PR>.

## References

- <Specs, diagrams, external documents. For external documents, the date you checked them.>
