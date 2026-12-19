# Author run instructions in POML and deliver Markdown to Copilot

**Date:** 2026-12-18

**Status:** Approved by the owner, 2026-12-18. Not shipped.

## 1. Intent

An agent starting a fresh turn should know what to do, what it may change,
how to verify the result, who publishes it and when to stop. A maintainer
changing a shared rule should edit it once and see which passes, agents
and skills use it. The unit of success is a correct handoff, not the
number of strings moved out of TypeScript.

**Owner decisions:** Use Microsoft Prompt Orchestration Markup Language
(POML) throughout factory-authored issue-run instructions. Render at build
time. Deliver readable Markdown, not POML tags. Add actual run facts at
dispatch. Cover all supported passes, the bundled agents, skills and rules,
with offline checks and a separate, owner-authorized comparison of agent
outcomes. Make escalation explicit without changing what the runtime
commits or pushes after a turn. The implementation choices below are
engineering proposals.

### Why here

- The [GitHub builder](../../../src/server/slices/runs/runtimes/github-managed/instructions.ts)
  and [local builders](../../../src/server/slices/runs/runtimes/factory-managed/instructions/)
  repeat the plan format, verdict rules, verification steps and some retry
  guidance. But telling a GitHub agent to push and a local agent **not** to
  push is intentional. Share the rule, not the entire message.
- [BYOC](../../../src/server/slices/runs/runtimes/byoc/) reuses local prompts,
  then appends tool and workspace instructions after size checking. During
  [conflict resolution](../../../src/server/slices/runs/runtimes/byoc/conflicts.ts)
  it asks the agent to merge even though the [runner](../../../src-byoc/runner/src/session_manager.rs)
  starts that merge before the container. A single handoff must replace
  both directions, including on retries.
- The [four packages](../../../agents/) contain four agent definitions,
  four rule documents, five skills and five verification scripts.
  [Loadout pinning](../../../src/server/slices/loadouts/run-store.ts)
  substitutes [separate planner and reviewer skills](../../../src/server/slices/loadouts/constants.ts)
  for BYOC and rewrites other Markdown. Changing the local copy alone
  does not change what every agent receives.

### Scope limits

Do not change issue drafting, scheduled jobs, agent/skill proposal generation,
legacy proof prompts, repository contributor instructions or owner-authored
content. Do not introduce a portal editor, a per-turn prompt archive, an
LLM provider, a runtime, a flag or a new wire format. Git history and the
generated outputs show the impact of a change; they are not an audit of
every past model input. Leave orchestration, permissions, tools, approval,
effect reconciliation and final merge authority unchanged.

## 2. Approaches

| Approach | Consequences | Decision |
| --- | --- | --- |
| Render trusted POML during generation/build. Assemble the resulting Markdown with typed facts at dispatch. | All instruction variants can be inspected before release. No interpreter in a running factory or runner. Requires deterministic generation and a stale-output check. | **Owner selected.** Runtime responsibilities are already known; issue text is not needed to author policy. |
| Render the entire pass in Node at dispatch. | Easier to put every conditional sentence in a template. Adds a production dependency, live evaluation and a new failure path per pass. Agent and skill packages still need native Markdown. | Not selected. |

### What the upstream project establishes

Checked 2026-12-18 against [Microsoft's repository](https://github.com/microsoft/poml)
and the [v0.0.8 release](https://github.com/microsoft/poml/releases/tag/v0.0.8),
marked pre-release. Its [TypeScript interface](https://github.com/microsoft/poml/blob/v0.0.8/docs/typescript/index.md)
is explicitly unstable. Pin `pomljs` exactly to `0.0.8` as a development
dependency with the lockfile, not `main` or a nightly. First verify the
published package from the approved feed on the pinned Node toolchain,
with install scripts disabled and rendering offline. If this fails, stop
and revisit the dependency; do not silently substitute another renderer.

The [instruction elements](https://github.com/microsoft/poml/blob/v0.0.8/packages/poml/components/instructions.tsx)
give prose structure. `role` is not an SDK identity or permission, and
`output-format` does not validate a reply. The [published evaluation](https://arxiv.org/abs/2508.13948)
studied authoring, an application and table question answering, not these
Copilot passes. Do not promise lower token use or better compliance without
measuring them here.

## 3. What each agent receives

Each turn stands alone, including a correction or retry. A short opening
identifies the **role and task**. Labeled sections give **context** (bound
facts followed by separately fenced inputs), **constraints**, **verification**,
**output** and **when to stop**. State one course of action for this turn,
not a decision tree for other runtimes. Put the most important restriction
next to the task. Do not rely on a skill being opened or an earlier turn
being in memory.

For example, a reviewer checks one specified commit against every criterion,
writes only the assigned review document, and supplies evidence for every
result. The policy for approval is shared. The last step differs:

| GitHub-managed | Factory-managed | BYOC |
| --- | --- | --- |
| Commit and push only the review document on the current PR branch. Stop. | Run the bundled validator, correct problems and call `submit_review`. On acceptance leave the changes for the factory. | Verify the file and finish the turn. The runner commits and pushes. Do not instruct the agent to use local submission tools. |

### Pass coverage

There are **26 supported combinations**: nine GitHub-managed, nine
factory-managed and eight BYOC. The first row maps two existing identifiers
to one task. Use the [pass kinds](../../../src/shared/slices/runs/constants.ts)
and the [GitHub spec union](../../../src/server/slices/runs/runtimes/github-managed/instructions.ts)
as exhaustive checks, not a new wire enum. Classic Git uses the
factory-managed path. A retry selects the relevant pass with fresh context.

| Pass | Required task, output and stopping point | Runtimes |
| --- | --- | --- |
| `planner_assignment` / `planner_initial` | Inspect the issue and repository. Write only the v2 plan and ADR for owner approval. No implementation. | All |
| `planner_revise` | Read the current plan, apply fenced owner feedback and change the plan; update the ADR where needed. | All |
| `planner_fix` | Correct the specified validation failure using bounded diagnostics. Do not broaden scope. | All |
| `planner_replan` | Write or replace the plan and ADR on the existing branch. Stop for approval. | All |
| `implement_piece` | Implement only this approved piece. Respect dependencies, protected paths and applicable evidence requirements. Verify a real change. | All |
| `review_piece` | Inspect the bound head and previous review if present. Write only the review file with prose and a trailing v2 verdict. No fixes. | All |
| `fix_piece` | Check findings, applicable native review feedback and failed checks against scope; fix valid defects and verify again. | All |
| `resolve_conflicts` | Preserve both sides and the bound heads, verify the resolution, then hand off. This is not permission to merge the PR. | All |
| `fix_visual_evidence` | Supply real, matched before/after images. Update the PR evidence on GitHub or stage the local manifest for the factory. No unrelated edits. | GitHub and factory only |

### Delivery differences

- **GitHub-managed:** The assignment asks for the initial draft PR.
  Subsequent mentions stay on that PR, respect its draft state and tell the
  agent which changes to push. Conflict work requires the true merge commit
  and ancestry checks. No factory plugin, local script path or SDK tool is
  assumed. The separate native [Copilot review request](../../../src/server/slices/runs/runtimes/github-managed/pieces.ts)
  has no factory prompt to convert.
- **Factory-managed:** The agent edits the private working tree. The factory
  owns commits and publication, including for Classic Git. Keep absolute
  workspace guidance, the applicable verification commands and the
  [role's actual tools](../../../src/server/slices/runs/runtimes/factory-managed/factory-tools.ts).
  Planners use `submit_plan`, reviewers use `submit_review`; acceptance by a
  validator is not owner approval. `ask_requester` escalates and ends the
  attempt. Conflict resolution works on the prepared merge, not a new one.
- **BYOC:** Use the assigned container paths and allowed write scope.
  Resolve the [pinned manifest](../../../src/server/slices/loadouts/run-store.ts)
  for the same run, role and digest as the lease. Describe only built-in
  tools both pinned and [permitted by the runner](../../../src-byoc/runner/src/factory_tools.rs).
  In particular, neither submission tool is available. [Runner policy](../../../src-byoc/runner/src/policy.rs)
  denies the planner and reviewer shell access. Neither the turn nor a
  selected skill should require them to run commands. Never assume a local
  script, screenshot support or an owner customization. Keep the implementer
  lease/loadout for conflicts but give the **resolver** task: resolve the
  prepared merge, do not start it again, and leave publication to the runner.

### Blocked turns and retries

- Check prerequisites before editing. Use `ask_requester` locally, or
  `ask_owner` when pinned for BYOC, otherwise the runner's existing
  [native question channel](../../../src-byoc/runner/src/session/adapter.rs).
  On GitHub, report the blocker on the existing task/PR. If unanswered,
  stop rather than guessing or claiming success. No new tool, state or
  refusal is implied: a normal BYOC turn can still trigger the runner's
  post-turn commit and push of pending edits. A guaranteed publication
  block would need a separate runtime change.
- Reviewers cite evidence actually available for the bound head. A file
  inspection can establish a source-level criterion; it does not establish
  that a test ran. Do not assume [local staging files](../../../src/server/slices/runs/runtimes/factory-managed/visual-evidence.ts)
  are still present. The factory's [evidence checks](../../../src/server/slices/runs/pull-checks.ts)
  remain independent. Record an observed failure with a concrete finding.
  If neither pass nor failure can be established, request the missing
  evidence before writing a verdict. Do not invent a finding, a pass or a
  third verdict value to satisfy the schema.
- Verify the bound heads and actual merge state before conflict edits.
  A retry with no active merge must not start a second merge, switch the
  [local validator](../../../agents/factory-merger/skills/factory-merger/scripts/check-merge-state.mjs)
  to a weaker check or turn into unrelated repairs. If the required state
  is absent, escalate. Keep failure-specific advice consistent: locally
  and on BYOC, a failed ancestry check must not inherit GitHub instructions
  to fetch, commit and push.

## 4. Source of truth and build

Use a build-only `prompts/runs/` tree, outside the recursively copied
plugin directories. Group sources by intent:

```text
prompts/runs/
  shared/          trust rules, plan and verdict requirements
  planner/         role, skill, initial, revise, fix, replan
  implementer/     role, skills, implement, fix, evidence repair
  reviewer/        role, skill, review
  merger/          role, skill, conflict resolution
  delivery/        publication, tools, escalation and handoff variants
```

Use real `.poml` documents for the instruction prose. A shared verdict
rule is one source used by both review builders and the relevant packaged
guidance. The agent definition owns enduring role and scope, rules own
invariants, the skill owns the procedure and scripts, and the pass owns
the immediate assignment and handoff. Reference the same source where
repetition is necessary. Do not paste every skill into every prompt.

Give each reusable section a stable source-relative name. A small, closed
build mapping associates those names with the fields of a pass or native
document. Render named sections independently rather than parsing headings
back out of Markdown. Render alternatives for conditional guidance such as
prior review, visual evidence or escalation; select only applicable sections
at dispatch. Do not build a second template language, run regular expressions
over generated policy or insert live values through string substitution.

For example, the shared reviewer task can be authored as a complete unit:

```xml
<poml>
  <task>Check the bound commit against every acceptance criterion. Do not fix the code.</task>
</poml>
```

The generated task supplies that section once. The commit, criteria and
review path arrive as facts, and a separate handoff supplies the final action.
Use `role` and `output-format` similarly. Do not add a second heading to a
section the renderer has already labeled.

### Build trust and failure handling

Treat templates as reviewed build inputs, never as a format for uploads.
The [upstream reader](https://github.com/microsoft/poml/blob/v0.0.8/packages/poml/file.tsx)
can read other files and evaluate JavaScript expressions. Use a closed,
static subset: explicitly rooted POML documents with semantic instruction
and basic text/list elements. Validate elements, attributes and structure
**before** evaluation. Reject unknown markup, expressions, control flow,
includes, external data, media, scripts, tools, metadata and truncation
directives. Share by section ID in the build mapping, not file access from
the template. Only read declared regular files under the source root.

Use the [package root's strict rendering path](https://github.com/microsoft/poml/blob/v0.0.8/packages/poml/index.ts)
in build tooling, with [tracing](https://github.com/microsoft/poml/blob/v0.0.8/packages/poml/util/trace.ts)
disabled before loading it. Do not assume a successful `read`/`write`
means every element rendered: diagnostics can accompany partial output.
Reject diagnostics, missing or blank sections, unresolved bindings, and
anything other than a single Markdown string. Report only the source ID,
location and safe error category. Validate the whole set before writing it.

### Outputs

**Generated products, checked into Git for source execution:**

1. The existing `.agent.md`, `com.github.copilot/rules/trust-boundaries.md`
   and `SKILL.md` paths under [agents](../../../agents/). Keep YAML metadata
   in the build mapping, separate from rendered bodies. Preserve names,
   phases and skill references, and omit agent model/tool overrides.
   Do not generate or move the five
   helper scripts. Check the results with the existing [agent](../../../src/shared/slices/agents/format.ts)
   and [skill](../../../src/server/slices/skills/format.ts) parsers.
2. Typed, data-only Markdown sections under the [runs instruction module](../../../src/server/slices/runs/instructions/)
   and generated BYOC built-in skill variants in [loadouts](../../../src/server/slices/loadouts/).
   Keep them local to the owning slice. These are static instructions, not
   assembled prompts, runtime data or test snapshots.

The generator owns its outputs. Use a write command for authors and a
non-writing check in diagnostics and builds. The check renders in memory,
rejects missing, extra, stale or hand-edited outputs, and lists affected
source IDs, pass variants and output paths, never prompt bodies. Normalize
LF, ordering and final newlines; omit timestamps and machine paths. No
generation on server startup. A clean checkout must still support tests
and source-based proofs before `dist` exists. Keep the [artifact copy](../../../scripts/build-artifacts.mjs)
and desktop layout; allowlist build inputs in [`.containerignore`](../../../.containerignore).
Verify the [container's offline build](../../../Containerfile) and that the
production artifact needs neither POML sources nor a renderer.

## 5. Dispatch and validation

Keep the existing typed pass specs and [instruction blueprint](../../../src/server/slices/runs/instructions/blueprint.ts).
Replace authored sentences in the builders with the generated sections.
Make role and stopping conditions explicit in the rendered result. Supply
only the relevant facts through typed fields: paths, piece and issue IDs,
revision, review round, exact SHAs, scope, script invocations, permitted
tools and actionable diagnostics. Keep limits, heading requirements and
parser-checked examples coupled to [plan-v2](../../../src/server/slices/runs/instructions/plan-v2.ts)
and [verdict-v2](../../../src/server/slices/runs/instructions/verdict-v2.ts),
not a second schema in POML. A review must cover every criterion exactly
once; approval requires all passes and no findings.

Adapters choose handoffs from capabilities. Keep runtime names out of
the shared renderer. Replace the BYOC post-render append with contributions
to the blueprint **before** rendering and measuring. Extend the existing
[BYOC bridge](../../../src/server/slices/runs/byoc-bridge.ts) to provide the
digest and effective built-in tool names together. Missing pins must fail
before dispatch, not fall back to current defaults. Do not modify the lease
protocol.

- Keep [untrusted data fences](../../../src/server/core/security/text-neutralizer.ts)
  for issue and owner text, comments, feedback, plans, findings, check data
  and retry guidance. No owner or repository content becomes template
  source, an include path or an expression. Preserve escaping, neutralization
  and truncation order. Only designated narrative inputs may be shortened.
- Measure the **complete** UTF-8 payload: 32,768 bytes for assignments,
  65,536 with 256 reserved for the [comment marker](../../../src/server/slices/runs/runtimes/github-managed/mentions.ts),
  262,144 with 1,024 reserved for local and BYOC turn prompts. Keep exactly
  one live leading `@copilot ` on PR mentions and none on assignments.
  Preserve the existing oversize refusal and phase-specific handling.
  An invalid or missing contract must not dispatch partial instructions.
- Select generated variants for **built-in** skills before hashing the
  delivered BYOC bytes. Remove the hand-maintained duplicates and prose
  rewriting for those built-ins only. Preserve the existing adaptation of
  owner/plugin Markdown, source versions, file modes, hashes and read-only
  mounts. Never reinterpret or repin an existing loadout. The digest is of
  what is delivered; a change to a BYOC variant need not change its local
  skill. Existing active runs keep their pinned files. Future turns use
  the installed build's instructions and the run's pinned capabilities.

## 6. Evidence and acceptance

1. **Generation:** Render twice offline and compare bytes. Fail on invalid
   sources, unresolved sections, duplicate identities, stale outputs or a
   missing pass. Change one shared review rule and demonstrate which
   variants change while unrelated ones stay identical. Validate all native
   packages, scripts, idempotent seeding, source and built layouts.
2. **Every pass:** Exercise all 26 combinations in memory through their
   real builders and verify delivery at the assignment, comment, SDK and
   lease seams. Check the task, authority, required evidence, stop condition,
   unavailable tools and forbidden actions, not just the presence of headings.
   Cover optional tools removed from a pin, owner retries, prior reviews,
   correction diagnostics, native findings, active merges and evidence
   on/off. No unsupported BYOC evidence pass or competing merge directive.
3. **Contracts and safety:** Pass examples through the actual validators.
   Exercise bad provenance, malformed output, literal template-like input,
   closing fences, mentions, comment markers and multibyte data at each
   budget, including BYOC guidance. Confirm rejection happens before
   dispatch. Use synthetic data and report IDs/counts only. No complete
   prompts, transcripts, secrets or personal data in fixtures, snapshots,
   logs, events or test output.
4. **Agent behavior, separately authorized:** Use the [live-proof precautions](../../live-proofs.md)
   on approved disposable repositories only. Compare baseline and candidate
   on the same starting revisions and controlled tasks per runtime, holding
   model/settings constant where possible. Include an invalid plan, an
   in-scope defect, a review with a failing criterion, a prepared conflict
   and, where supported, missing evidence. Count first-attempt handoffs
   accepted by existing checks, wrong-path edits and retries per eligible
   pass. A valid `changes_requested` review is success, not a retry.
   Report denominators, unsupported cases and provider failures separately.
   Investigate any wrong-scope action or regression before rollout. Offline
   checks demonstrate the instructions' shape, not model understanding.
   This design does not authorize spending quota or writing to GitHub.

## 7. Constraints and builder discretion

Follow [ADR 0003](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md),
[0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md),
[0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) and
[0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md).
Keep the [runtime matrix](../../architecture/runtime-capability-matrix.md),
[threat model](../../architecture/threat-model.md) and relevant proposals
(0012, 0016, 0019, 0023, 0024, 0030, 0032) in view. Extend, rather than replace,
the [instruction engine design](2026-12-07-github-managed-instruction-schemas-design.md).
Record the authoring dependency as a proposed decision under
[ADR 0000](../../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md)
alongside adoption. Update the overview, decision index, glossary and
affected diagrams when the implementation changes.

The builder can choose section granularity, generator internals, command
names and exact wording within these contracts. Do not maintain two editable
sources, change permissions to fit a prompt, or ship a partial conversion
behind a switch. Roll back the POML sources and their generated outputs
together, without rewriting run history.
