# Agent factory and operations UI benchmark

Date: 2026-11-28 · Scope: the web and desktop interfaces of coding-agent orchestration products, plus operations tools with dense, control-heavy UIs · Method: official docs, changelogs, product pages and public issue trackers, read 2026-11-28. No signed-in product UI was inspected and no account was created.

Legend: **✓** = primary source, rechecked. **P** = primary source, read once. **S** = secondary (forums, issue trackers, reviews). **U** = not verified.

This is research input for the [portal control room design](../specs/2026-11-28-portal-control-room-design.md). Nothing here is a decision.

## Summary

- **The field has converged on an action-bucketed queue.** Serious products group agent work by what the person owes, such as Needs you, Working, Ready and Done, rather than by chat thread. Examples: the Copilot app's project Overview ✓, Claude's agent view ✓, Factory's Tasks ✓, Warp's Home ✓, Devin P and OpenHands P. Our Active Sessions already follows this. Two gaps remain: typed attention items, and resolving or undoing them.
- **The closest analogues to team runs** are Warp Factories (blueprint gates, a "Waiting on you" home, cost per PR) ✓, Devin Bots P, the Copilot app's projects ✓, Factory Workstreams P, Harness Cosmos (spec gate, draft PR, independent reviewers) P, and OpenHands' software-factory automations with role-scoped tokens ✓. "Software factory" is a crowded label. None of these is self-hosted, cross-provider and honest about unmeasured cost.
- **Honest cost is rare.** OpenHands separates a measured $0.0000 from an unreported cost ✓. Warp labels cost "an estimate, not an invoice" ✓. Cursor's API fills missing usage with zeros ✓.
- **Gates that work** have bounded revisions, a required note on "request changes", and actions stamped with the version they apply to (Factory P). Reviewer verdicts are advisory and bound to the head commit (OpenHands, Harness P). On GitHub, the requester's approval of a Copilot PR doesn't count toward required reviews ✓.
- **Compact UIs get there** by making the chrome recede (Linear's March 2026 refresh ✓), by expanding detail in place with compact history (Buildkite, Temporal P), and with explicit no-data states and a time-range grammar (Datadog, Grafana P).
- **Churn is severe in 2026.** Jules is winding down ✓. Vibe Kanban's company shut down ✓. Conductor announced a shutdown, then reversed it ✓. Augment's Cosmos was sold to Harness ✓, and Cursor was acquired by SpaceX ✓. Keep the provider layer thin and lean on GitHub primitives.
- **GitHub overlaps part of our surface.** It has a repository Agents tab ✓ and the Copilot app, which now reaches Azure DevOps repositories for local sessions only ✓. The agent tasks REST API accepts only user tokens ✓. It reports each session's usage in AI credits or premium requests, which Software Factory already reads, but returns no agent output ✓. So the value we add is honest totals across sessions and runs, not access to usage.
- **No vendor documents a colour reserved for "waiting on a human".** Claude uses yellow ✓ and Codex amber P. Devin uses orange P and reuses it for minor bugs. Reserving amber for that one meaning is a real distinction.

## Agent products

| Product · status | Fleet view | States and attention | Human gates | Cost and limits |
| --- | --- | --- | --- | --- |
| GitHub Copilot: Agents tab (26 Jan ✓), Copilot app (Ignite ✓), mission control (Oct 2025 ✓) | Repository Agents tab with the list on the left and the log on the right. App projects group work as Needs input, Open, Working and Done ✓ | Agent tasks API states: queued, in_progress, waiting_for_user, idle, completed, failed, timed_out, cancelled ✓ | Draft PR with the requester as reviewer. "Approve and run workflows" in the merge box ✓ | Tokens and duration per session ✓. Budgets for user, cost centre, org and enterprise ✓. A steer uses credits ✓ |
| OpenAI Codex (desktop app; cloud tasks marked legacy P) | Projects, an Activity view (unread, running, waiting) ✓ | Running, Needs input, Ready, Blocked ✓. Amber means input required P | Enter approves and Esc declines. "Implement this plan?" P | 5-hour and weekly limits with reset times. Admin per-user limits; alerts don't stop usage P |
| Devin (2.2 UI; Bots added 19 Nov) | Home, Review, Automations; sessions grouped by status. Bots: Needs you first, saved filters P | Working, Ready, Blocked, Inactive P | Approval cards; same-kind requests merge P | ACUs with a size pill. Budget tree with up to 3 levels; sessions sleep at the limit P |
| Cursor cloud agents | Agents window with projects; agents nest under a parent P | Creating, Running, Waiting, Finished, Error, Cancelled, Expired P | Question cards survive reload P | Weekly pool. Per-run usage zero-filled ✓ |
| Factory (Droids, Workstreams) | Tasks: Waiting on you, Agents working, Waiting on agents, Done, closest to done first ✓ | "Plan needs approval", "PR ready to merge", "Fix failed" ✓ | Approve plan, Request changes (note required), Discard. A stale action reads "Not applied… Review again" P | 90% banner. Org alert "informational, not a limit" P |
| OpenHands (Agent Canvas) | Project board: Needs you, Working, Idle, Resolved P | Includes paused, rate_limited and "Needs review" P | Inline confirm bar with keyboard hints; high-risk banner P | Cost to 4 dp; measured zero ≠ unreported ✓. Alerts at 80/90/100%, separate from enforcement ✓ |
| Warp Factories | Personal Home with "Waiting on you"; Runs filters Active, Complete, Blocked, Failed ✓ | Working, Blocked, Failed, Canceled, Success P | Blueprint gate. Mark resolved with Undo; opening isn't resolving ✓ | Cost per PR (median), PR cycle time, autonomy ✓ |
| Claude Code (web, desktop, agent view) | Sidebar sessions filtered by status; awaiting-input count in the tab title ✓ | Yellow needs input, green done, red failed, grey stopped; icon shape shows the process state ✓ | Plan mode blocks edits. Space opens a peek with the question and an inline reply ✓ | Plan usage per session ✓ |
| Linear agents | "Delegated" in My issues; inbox shows "Agent finished" P | pending, active, error, awaitingInput, complete, stale ✓ | Elicitation with options; the human stays accountable P | Hover cost by model; usage explorer P |
| Local orchestrators (Conductor, Vibe Kanban, Nimbalyst, Sculptor) | Workspace sidebars and kanban boards P | Running, Idle, Needs attention P | Plan approval in chat; checks gate merge; CI babysitter capped at 3 P | Mostly estimates; some have no per-task cost P |
| Harness Cosmos / Intent | Sessions, run history P | in progress, blocked, waiting, review required P | Spec approval, then draft PR, then independent reviewers. "Agent approval is not a merge" P | Soft and hard budgets P |
| Jules (sunset, read-only since 11 Nov ✓) | Tasks by repository P | Includes AWAITING_PLAN_APPROVAL P | Plans auto-approve on a timer P | Task counts only P |

## Operations references

| Product | Pattern worth borrowing |
| --- | --- |
| GitHub Actions P | Failed steps open automatically, logs fold into groups, every line has a permalink. The deployment review dialog lists environments and takes a comment. |
| Buildkite P | The sidebar groups builds as Failed, Running, Passed and Waiting, with "Waiting for input" pinned high. Parallel jobs expand in place with failures first and "N hidden, show all". |
| Temporal P | History has Timeline, Compact and JSON views, and idle gaps collapse. Pending work shows "attempt n of max" with a retry countdown. Bulk actions echo the query and count. Saved views. |
| Vercel P | Log timestamps are permalinks. A Live toggle with "Show new logs" instead of auto-scrolling. Spend alerts at 50/75/100%. |
| Linear P | Display options per person. Filters, command palette, multi-select with a bulk bar, Space to peek. Insights excludes unstarted issues instead of plotting zero. |
| Datadog P | No Data is distinct from zero. The last incomplete interval is shaded as partial. Saved views store query, time range and facets. Typed time ranges. |
| Grafana P | Stat panels show "-" for no value. Time-range presets plus typed relative ranges. An "unsaved view" marker. |

## Patterns

| Pattern | Seen in | Use here |
| --- | --- | --- |
| Typed "needs you" queue | Warp ✓, Devin, Factory, Codex, Claude, Linear | **Adopt.** Plan approval, question, held CI, reconnect and recovery as typed items. Opening an item doesn't resolve it. |
| Action-ordered groups | Claude ✓, Copilot app ✓, Factory ✓, Devin, OpenHands | **Adopt.** Needs you, Ready for review, Working, Waiting, Done; closest to done first. |
| Blocked, failed, recovery and reconnect kept apart | Warp, Claude, Jules, Linear | **Adopt.** Each shows why it is stuck and one primary action. |
| One reserved attention colour plus words | Claude ✓, Codex, Conductor | **Adopt.** Amber only for decisions owed by the person, always paired with a label. |
| Peek and reply in place | Claude ✓, Warp ✓, Linear | **Adopt.** The question and a reply box sit at the top of the run page and in the queue. |
| Questions and approvals that survive reload | Cursor, Claude, Devin, Linear | **Adopt.** Pending interactions live on the server; replies are idempotent. |
| Waiting count outside the page | Claude ✓, Factory ✓, Codex ✓, Warp ✓ | **Adapt.** Tab title and favicon only; no push notifications. |
| Versioned plan gate | Factory, Warp, Codex, Harness | **Adopt.** "Revision 2 of 3", the approver and time, a required note on request changes, and a "Plan changed, review again" guard. |
| Checks computed from the plan, not model confidence | Devin, Jules | **Adapt.** Show verifiable checks: piece count, no dependency cycles, acceptance checks on every piece. |
| Dependency-aware piece rows | Buildkite, Linear sub-issues, Intent | **Adopt.** "Blocked by piece 2" with the reason; failures first. |
| Visible concurrency slots | Factory ✓, Cursor, Jules | **Adopt.** "Slots 2 of 3 busy"; a disabled Start says why. |
| Bounded loops with counters | Factory, Cursor, Sculptor, Codex | **Adopt.** "Review round 1 of 2". At the cap, the piece says so. |
| Merge readiness per PR | Conductor, Sculptor, Claude, GitHub | **Adopt.** Draft, open or merged; checks n of m; review verdict at the head commit. |
| Advisory reviewer verdicts tied to the head commit | OpenHands, Harness, Devin Review, GitHub ✓ | **Adopt.** A verdict goes stale on push and names the reviewer's model family. |
| Held-CI dialog | GitHub ✓, Buildkite, Vercel | **Adopt.** Workflow-file changes send the person to GitHub, with the reason shown. |
| Delegate is not the assignee | Linear, GitHub ✓ | **Adopt.** "Requested by you, worked by Copilot (model, session)" on every artifact. |
| Grouped activity log with permalinks | GitHub ✓, Buildkite, Vercel, Factory, Devin | **Adopt.** Event summaries grouped by piece and role, each with a link. |
| One-line "now" and outcome summary | Temporal, Claude, Jules | **Adopt.** "Building · last event 12 s ago"; "Draft PR #61 · 6 of 6 checks". |
| Live, polled or stale indicator | Devin, Vercel, Factory ✓ | **Adopt.** Every live surface says how fresh it is. |
| Measured versus unknown cost | OpenHands ✓, Warp ✓, Linear | **Adopt.** "—" when unreported; totals read "≥ 46.2" with the number of silent sessions. |
| Cost per outcome | Warp ✓, Factory U | **Adapt.** Median credits per merged PR, with the sample size. |
| Layered budgets, alert separate from enforcement | GitHub ✓, OpenHands ✓, Vercel | **Later.** Label every limit as enforced or advisory when budgets arrive. |
| Saved views with facet counts | Temporal, Datadog, Linear, Grafana, Factory | **Adopt.** Named views with a "modified" marker and a shareable URL. |
| Keyboard-first with bulk actions that echo | Linear, Devin, Claude, Temporal | **Adopt, in phases.** J/K, Enter, X; bulk Stop repeats the filter and count. |
| Chrome that recedes | Linear ✓, Grafana ✓ | **Adopt.** A quiet rail and fewer borders; colour reserved for state. |
| Kanban, canvas or chat as the main surface | Vibe Kanban, Conductor, Devin, Factory | **Avoid.** States come from the system and can't be dragged, and a chat gives an ambiguous record. |

## Anti-patterns

1. **Unknown usage filled with zeros:** Cursor's API ✓, a Paradev "Cost to you: $0" P, a Factory "success" with 0 tokens S.
2. **Human gates that approve on a timer:** Jules P.
3. **Gates that look enforced but aren't:** Factory's docs say plan approval isn't enforced P. Cursor's approval check is off by default P.
4. **Overloaded status colours and names:** Devin reuses orange P, Vibe Kanban shows idle as waiting for input P, OpenHands shows idle as working S.
5. **Failure states that vanish or never appear:** a failure banner lost on reload in OpenHands S, a GitHub session stuck for 19 hours with no stop S, and a Codex publish stuck for over 28 minutes with no error S.
6. **Redesigns that remove information:** GitHub's Agents tab dropped the files-changed view S. Codex's cloud redesign lost history and one-click Create PR S.
7. **Unscoped lists:** CLI sessions flood the Codex sidebar S, and Cursor's multi-repo agents are missing from its web list S.
8. **Opaque units and unexplained meter jumps:** Devin's ACUs S, and Factory's counters jumped to 100% in 4 minutes S.
9. **Hidden controls:** Buildkite's unblock button appears only on canvas hover S.
10. **Advisory limits presented as caps:** Factory, Linear and Cursor document their limits as approximate P.

## Gaps

- Signed-in UIs were not inspected (Codex web, cursor.com/agents, the Devin app, the Jules app). State names come from docs, APIs and changelogs; their colours, type and radii are U.
- Reddit and X were not reachable. Complaints come from GitHub issues, forums, Hacker News and G2 (S).
- Kiro, Amp, Replit, Tembo and Zed's parallel agents were not covered.

## Sources

All read 2026-11-28 over HTTPS.

- **GitHub ✓:** [Agents tab](https://github.blog/changelog/2026-01-26-introducing-the-agents-tab-in-your-repository/), [mission control](https://github.blog/changelog/2025-10-28-a-mission-control-to-assign-steer-and-track-copilot-coding-agent-tasks/), [AI controls](https://github.blog/changelog/2026-02-26-enterprise-ai-controls-agent-control-plane-now-generally-available/), [Copilot app at Ignite](https://github.blog/changelog/2026-11-17-github-copilot-app-microsoft-ignite-releases), [manage and track agents](https://docs.github.com/en/copilot/how-tos/copilot-on-github/use-copilot-agents/manage-and-track-agents), [agent tasks REST](https://docs.github.com/en/rest/agent-tasks/agent-tasks), [Copilot app projects](https://docs.github.com/en/copilot/how-tos/github-copilot-app/working-with-projects), [budgets](https://docs.github.com/en/copilot/concepts/billing-and-usage/organizations-and-enterprises/budgets).
- **Codex:** [notifications](https://learn.chatgpt.com/docs/notifications.md) ✓; changelog, cloud and code review docs P.
- **Devin:** [Bots](https://docs.devin.ai/work-with-devin/bots.md) ✓, [Devin Desktop](https://devin.ai/blog/windsurf-is-now-devin-desktop) ✓; release notes, review and budgets docs P.
- **Cursor:** [cloud agent API, zero-filled usage](https://cursor.com/docs/cloud-agent/api/endpoints) ✓, [acquisition](https://cursor.com/blog/joining-spacex) ✓; cloud agent and Bugbot docs P.
- **Factory:** [Tasks](https://docs.factory.com/workstreams/tasks) ✓, [software factory](https://factory.com/product/software-factory) ✓; steer and settings docs P.
- **OpenHands:** [budgets](https://docs.openhands.dev/openhands/usage/cloud/organizations/budgets) ✓, [software factory use case](https://docs.openhands.dev/openhands/usage/use-cases/software-factory) ✓; issues #16752 and #17887 S.
- **Warp:** [Factory home](https://docs.warp.dev/factories/factory-home/) ✓, [Factory dashboard](https://docs.warp.dev/factories/factory-dashboard/) ✓; blueprint gates P.
- **Claude Code:** [agent view](https://code.claude.com/docs/en/agent-view.md) ✓; web, desktop and projects docs P.
- **Linear:** [agent interaction](https://linear.app/developers/agent-interaction) ✓, [design refresh](https://linear.app/now/behind-the-latest-design-refresh) ✓; display options, views, filters and insights docs P.
- **Local orchestrators:** [Vibe Kanban shutdown](https://vibekanban.com/blog/shutdown) ✓, [Conductor is back](https://conductor.build/changelog/0.94.2-conductor-is-back) ✓; Sculptor, Paradev and Nimbalyst docs P.
- **Harness Cosmos:** [acquisition](https://harness.io/blog/harness-acquires-augment-code-cosmos) ✓; Cosmos docs P.
- **Jules:** [changelog](https://jules.google/docs/changelog/) ✓.
- **Operations tools P:** GitHub Actions deployment reviews and run logs; Buildkite build page, block steps and log output; Temporal web UI, list filters and actions usage; Vercel deployment checks, spend management and logs; Datadog time frames, saved views and query value widgets; Grafana visualizations and its [2026 visual refresh](https://grafana.com/whats-new/2026-10-26-grafana-visual-ui-refresh/) ✓.
