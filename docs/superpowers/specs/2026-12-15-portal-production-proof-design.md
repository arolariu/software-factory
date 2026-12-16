# Production Proof: the Software Factory portal

**Status:** Approved for planning, 15 December 2026. The owner selected
the shell, all 13 navigation destinations and the individual run view,
including the two read-only additions below. These are design targets,
not shipped behavior. See the [implementation plan](../plans/2026-12-15-portal-production-proof.md).

## Intent

One developer supervises work across repositories. They should be able to
identify the work, see what is blocking it, inspect the evidence and choose
the next action without losing their place. **Looking at work must not
start it.** A change of repository must not hide a decision anywhere else.

Use the [portal brief](../../../.impeccable/surfaces/portal.md) and the linked
route briefs for the selected compositions. The offline design archive
preserves the actual studies, sample data, alternatives, decisions and
measurements separately from the application. The samples are not fixtures,
API promises or production assets.

## Approaches considered

The initial **Ledger** made triage fast but could not show parallel progress.
**Inspector** kept detail beside the selection but squeezed long work titles.
**Stage map** made several runs comparable but did not explain an individual
blocker. The owner chose the shared shell and the map for Runs only. The
other screens were designed individually, not filled in with the initial
placeholder lists.

The common pattern is a compact register with the right amount of evidence
for the task. Opening an issue should not obscure the queue. Editing a
definition needs a real file workspace. Comparing measured usage needs a
longer report and a persistent route back to the contributing runs.

## Selected experience

| Surface | What the owner sees and controls |
| --- | --- |
| [Shell](../../../.impeccable/surfaces/portal.md) | Folded mark, 208px rail, compact command bar, repository scope, palette, freshness, global attention, credits and account. A footer dialog combines the shortcut reference and mode. |
| [Overview](../../../.impeccable/surfaces/src-web-overview-overviewpage-svelte.md) | **More room for evidence.** The selected decision and revision occupy the left side. Other requests and work in progress share the right. Stage totals, PR outcomes, weekly usage and model mix span the bottom. |
| [Runs](../../../.impeccable/surfaces/src-web-runs-runspage-svelte.md) | **Stage map.** Align Plan, Approve, Build, Review, Resolve and Merge. Keep the reason, action and measured cost visible. A hold has no invented progress. |
| [Individual run](../../../.impeccable/surfaces/src-web-runs-rundetailpage-svelte.md) | **Evidence ledger.** Overview, Pieces, Plan, Files, Sessions, Activity and Cost. Keep the reviewed head visible. The Overview summaries lead into supporting views. Files is read-only. Activity has a collapsible filter rail. |
| [Issues](../../../.impeccable/surfaces/src-web-work-issuespage-svelte.md) | **Inline work order.** Expand the issue in place to read the discussion and inspect launch options. Preserve editing, draft recovery and separate publication and launch. |
| [Pull requests](../../../.impeccable/surfaces/src-web-work-pullrequestspage-svelte.md) | **Query bar.** Keep the dense Cross-filter table, not the original filter matrix. Combine conditions, inspect the branch and choose GitHub review or the linked run. |
| [Insights](../../../.impeccable/surfaces/src-web-insights-insightspage-svelte.md) | **Provider flow and Evidence grid.** Link the Sankey, timeline and second screen to a resizable run grid. Inspect provider families and models, selected contributions and full-run totals. |
| [Information](../../../.impeccable/surfaces/src-web-information-informationpage-svelte.md) | **Runtime switchyard.** Open an explanatory record at each station. Compare the two execution routes with the separate, proposed BYOC route. |
| [Jobs](../../../.impeccable/surfaces/src-web-jobs-jobspage-svelte.md) | **Pinned output with Run ledger.** Keep the live job and template register, compact outcome pills and three adjustable boundaries. Move execution history into Last job runs. Last Run always shows the latest input, output and details. |
| [Agents](../../../.impeccable/surfaces/src-web-settings-agentspage-svelte.md) | **Definition editor with Open files.** Keep a collapsible file tree, quick file tabs and local revision context. Switch between source, rendered instructions, history and custom editing without losing drafts. |
| [Plugins](../../../.impeccable/surfaces/src-web-settings-pluginspage-svelte.md) | **Package workspace.** A collapsible register and file tree surround the editor. Inspect the saved version, its diff, MCP setup and proposed loadout, including exclusions. |
| [Skills](../../../.impeccable/surfaces/src-web-settings-skillspage-svelte.md) | **Bundle explorer with Editor workbench.** No banner. Follow local references from the playbook, edit text files independently and inspect a specific version or draft on demand. |
| [MCP servers](../../../.impeccable/surfaces/src-web-settings-mcpserverspage-svelte.md) | **Configuration map.** Inspect transport and write-only reference status, compare listed and declared tools, and decide whether to accept changed definitions. |
| [Runners](../../../.impeccable/surfaces/src-web-settings-runnerspage-svelte.md) | **Gateway desk.** Explain what can be done now. Pairing, Copilot approval, connectivity and eligibility for execution are separate. |
| [Settings](../../../.impeccable/surfaces/src-web-settings-management-svelte.md) | **Compact controls.** Connections; Agentic Runs with a resizable phase index; Managed Runtimes with a compact GitHub, Factory and BYOC ledger. No Preferences tab or Match all to Planner. |

## How the pieces work together

**Navigate and return.** Use the [existing routes](../../../src/web/shell/routes.ts)
and history. Preserve scope, filters, selected rows and focus on return.
Do not move a record under the pointer on a live update. Deep links to a
run, piece, decision or session override the initial Overview tab. Keep
Active Sessions and the connection workbench reachable. Apply the shared
visual treatment to setup, sign-in, loading, empty, denied, error and
not-found states without replacing their specific recovery actions.

**Read and decide.** Follow the [run projection](../../../src/server/runs/control-room.ts)
for states and attention. A later stage does not prove an earlier check
passed. A finished run need not have merged. Use the actual runtime and
capabilities, keep mirrors read-only until takeover and preserve confirmation
for bulk stop. Keep the existing [composer choices](../../../src/web/work/IssuesPage.svelte):
create only, explicitly create and start, or create and start with custom
options. A plain create never starts work. If launch fails after publication,
keep the new issue and retry the launch, not the publication.
Follow [ADR 0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md):
confirm the PR, method and reviewed head. A changed head invalidates that
review. No list, preview or filter triggers a write.

**Measure honestly.** Distinguish counts of requests from counts of runs.
Stage totals show current occupancy in the scoped in-flight set, including
Held, not cumulative milestones within the reporting period. Label that
snapshot separately from the time-bound charts. Compute ranges and
comparisons from compatible data only. Unknown attribution is different
from missing cost. Keep lower bounds, exact tables, accessible chart values,
paging and stale-snapshot recovery. Catalog badges should use the working
Settings reads for skills and MCP servers. Never treat a failed request
or the first page as a verified total.

**Edit safely.** A selected file, a draft and a saved revision are different
things. Preserve uncommitted text when switching tabs, previewing another
version or pinning execution output. Within the signed-in session, keep
recoverable drafts in memory scoped to the owner, repository and record.
If leaving would destroy a draft, offer to stay or explicitly discard
before navigating. Never restore a draft under another account or repository.
Reverting one file must not discard a sibling draft. Commit a skill bundle
as a single version. Inspect text,
paths, size, links and complexity without executing code. Real inspections
must start on demand, identify their input and not apply late results to a
different version. The animation in the studies illustrates feedback, not
actual analysis. Preserve validation errors, conflict comparison, cancellation
and undo. Keep built-ins read-only, secrets write-only and browser drafts
out of durable storage.

**Configure once.** Planner, Implementer, Reviewer and Merger have separate
model selectors. The first three have loadout previews; Merger has no
loadout and cannot authorize a merge. The GitHub tab explains access and
cloud model restrictions. Factory owns host and local concurrency settings.
BYOC Setup is inside the BYOC tab, with the same settings and behavior as
Runners. Avoid divergent copies. Keep [runtime boundaries](../../architecture/runtime-capability-matrix.md):
pairing never enables dispatch, and neither current issue runtime mounts
owner customizations. Keep prior Settings links working, including the old
shortcut hashes. Open the shortcut dialog from the rail, palette or existing
shortcut; retain On, Require Alt and Off, including while signed out.

## Visual and interaction requirements

Use [Production Proof](../../../DESIGN.md) and the [product constraints](../../../PRODUCT.md).
The light shell frames flat white record sheets. Use one line-icon family,
indigo for primary actions, violet for selection and amber only for a
decision owed. Name states in words. Preserve visible keyboard focus and
minimum contrast. Keep working text near 13px, reading text near 14px and
identifiers in monospace. Use tabular figures. Do not trade away accessible
targets for density.

- At 1080 x 720 the first decision and the key work-list actions must be
  reachable without sideways page scrolling. Preserve the selected PR
  density for ordinary single-line records: 18 full rows at 1080 x 720,
  24 at 1440 x 900. Let long titles wrap instead of clipping or covering
  the action.
- At 616 and 390 CSS pixels, collapse navigation and stack panes. Keep
  genuinely wide code and charts in their own keyboard-scrollable regions.
  Verify zoom, long paths, unavailable data and small heights.
- Keep J/K, Enter, Space and Escape consistent in lists. Use roving focus
  with arrows, Home and End in tabs. Do not capture typing in editable
  fields. Return focus after closing dialogs and inline disclosures.
  Provide keyboard resizing, sensible limits and a reset for adjustable
  panes. Respect reduced motion.
- Check the actual Svelte UI with isolated browser data and responsive
  renders. Include failure and cancellation paths. The archived Chromium
  checks establish study behavior only; they are not production validation.

## Approved read-only scope

The [PR response](../../../src/shared/api/schemas.ts) carries current and
previous paths, completeness, aggregate counts, checks and selected
documents. It does not provide general source text, patches or per-file
line counts. Include a bounded, on-demand read of a changed file and its
provider patch at the reviewed revision. Restrict it to the run's PR and
existing repository access. Keep the tree and an explicit GitHub handoff
when the content cannot be shown. Never substitute examples or fetch
arbitrary paths.

The [Insights drill-down](../../../src/server/runs/insights-reads.ts)
matches runs using their allocations but returns run totals for the queried
range. Those totals are not necessarily the selected day, provider or
model's contribution, or a lifetime total. Extend that read projection
to return exact selected contributions alongside the correct range and
whole-run values. Keep matching rows and label unavailable contributions
explicitly. Do not estimate them or fetch each run individually.

The two reads require review against the
[threat model](../../architecture/threat-model.md) and the existing
[same-origin contract](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md).
No new provider permissions, runtime, persistence, component framework,
deployment or feature flag is implied. Implementation details such as
component boundaries, exact breakpoints and control placement within a
selected region are left to the builder.
