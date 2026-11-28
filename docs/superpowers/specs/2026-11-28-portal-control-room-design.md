# Portal control room

**Status:** Proposed for review. Replaces the portal's information architecture and grows the Production Proof visual identity. Building starts after #17 merges. Builds on the [portal design](2026-11-26-storage-and-container-design.md), [Active Sessions](2026-11-26-active-sessions-attention-design.md) and the [GitHub team runs design](https://github.com/arolariu/software-factory/pull/17) (PR #17, open). Research input: the [UI benchmark](../research/2026-11-28-agent-factory-ui-benchmark.md).

## Intent

The portal was designed for one Copilot session per issue. Team runs (#17) turn each issue into a run: a plan with revisions, pieces filed as sub-issues, implementer and reviewer sessions with their own models, review rounds, held CI and measured cost. Today's four screens can't carry that, and they already feel thin. A session row shows only a repository, a title and a state, and Statistics is five numbers and two tables.

**Who it's for.** One persona: a developer, architect or team lead who starts and supervises their own Copilot work across a few repositories. They always use a laptop at 1080 × 720 CSS pixels or larger. On a typical day they have 5 to 10 runs in flight across 3 repositories; on a busy day, about 30. At up to 6 pieces per run, plus planner and reviewer sessions, that can be more than 100 sessions.

**What they need to see at a glance:**

- which runs are in flight, on which issues and in what state;
- which PRs opened and closed;
- how many AI credits went where;
- which models and skills were used;
- what worked, and what confused the agents.

**What they need to control:**

- create issues and start runs;
- approve plans, answer questions, steer, retry and stop running work;
- create, edit and remove their own skills and MCP servers;
- manage connections, Copilot accounts and run defaults.

**Success looks like this:**

- One look at the Overview tells the persona what needs them, what is moving and what it cost this week.
- Every decision is at most two clicks from any page.
- The portal stays fast and compact, and reads as one product.
- Nothing unknown ever shows as zero.

## Decided in conversation

| Topic | Decision |
| --- | --- |
| Persona | A developer, architect or team lead, on a laptop at 1080 × 720 or larger |
| Visibility | Only the signed-in person's own runs, data and details, behind sign-in |
| Scale | 5–10 runs across 3 repositories, up to about 30 |
| Identity | Grow the current identity (Production Proof); light only |
| Navigation | A left rail |
| Home structure | Control room: an Overview dashboard, with a page per run |
| Repository switching | One scope picker in the top bar |
| Run page | As sketched below |
| Access checks | Run automatically while the portal is open. A repository whose access lapses drops out on its own; the rest of the page stays. |
| Sequencing | #17 ships first, including its own screens. This design replaces those screens later and adds the data it needs in follow-up migrations. |
| Skills and MCP servers | Personal: each person owns their own, and only their own runs use them |

The requester made each decision above; the last three came after a builder review of the first draft. Points marked *(designer's call)* are proposals the requester saw and didn't correct.

## Goals, non-goals and anti-goals

**Goals**

- A control room for one person's runs. It has an Overview, Runs, a page per run, Issues, Pull requests, Insights, Skills, MCP servers and Settings, behind one left rail and one top bar.
- Every decision the factory is waiting on is visible from every page and reachable in at most two clicks.
- Measured cost, models, skills and friction, per run, per repository and over time.
- Live status wherever the factory has it, always with its freshness shown.
- One grown visual identity: compact by default, roomier where people read.
- Keyboard paths and a command palette for navigation and triage.

**Non-goals**

- Views of other people's runs, team dashboards, roles or multiple approvers.
- Shared skill or MCP server libraries.
- A dark theme, theme picker, custom branding or designed mobile layouts. Zoom reflow still applies; see Accessibility.
- Push notifications, email or chat integrations.
- A kanban board, canvas or chat as the main surface.
- Agent transcripts. GitHub keeps the full log; the portal shows event summaries.
- Enforced budgets.
- Azure DevOps runs, which #17 defers. Azure DevOps repositories still appear in Issues and Pull requests.

**Anti-goals.** The redesign has failed, however polished it looks, if it does any of these:

- shows anything from another person's runs or connections;
- shows unmeasured usage, missing data or an unknown state as zero, empty or running;
- lets a repository scope hide something that needs the person;
- uses amber for anything other than a decision the person owes;
- turns the Overview into a second copy of the Runs list;
- offers an action without saying what it will do, or hides why an action is unavailable;
- reorders a list under the person's cursor during a live update;
- ships a second look, such as stray purple, shadows on records or card grids for lists.

## Where the portal stands

Measured on `main` at d690a20 with sample data, at 1080 × 720 and 1440 × 900: [open issues](2026-11-28-portal-control-room/today-issues.png) and [Active Sessions](2026-11-28-portal-control-room/today-sessions.png) as shipped.

| Area | Today | Change |
| --- | --- | --- |
| Shell | The header holds the brand and four tabs. The 164px rail holds a static note. Every page repeats "Software Factory" as its title. | Navigation moves into the rail. The top bar carries scope, search and status. Each page is titled by what it shows. |
| Density | 14px text, 34px controls and issue rows of about 49px, so about 7 issues fit at 1080 × 720. | Compact lists at 13px with rows of about 32px. Roomy reading at 14px. |
| States | Every status chip is the same grey. Task detail shows raw values ("Task state: waiting_input", "812000000 nano-AI units") in two timestamp formats. | Status families with colour and words, formatted units and one time format. |
| Data | There's no run concept. Session rows lack duration, model, cost and PRs. Statistics labels repositories by their internal ID (`r-catalog`), which is a bug. Checking GitHub status takes a click. | Runs, pieces and sessions with their numbers, and live or polled status with its freshness. |
| Controls | No search, issue filters, keyboard paths or bulk actions. Each session row has both View issue and View task. | A command palette, filters, saved views, bulk Stop and one primary action per row. |
| Design records | PRODUCT.md and DESIGN.md are untracked and describe the Nov 26 preview. The shipped CSS drifted from them: action colour #583796 instead of #413a9d, 14px text instead of 13px, 34px controls instead of 28px. | One identity, recorded from the build. |

**What stays:**

- Stale, unavailable and empty remain distinct states.
- Amber means only that the person owes a decision.
- Records sit in ruled lists, not card grids, and evidence opens in place.
- Figures use tabular numerals.
- Segoe UI, light only.

## Approaches

**Visual identity**

| Option | Trade-offs | Outcome |
| --- | --- | --- |
| Grow Production Proof | Keeps its honesty rules and calm violet character, fixes the drift, and adds an operations vocabulary. Some may find the lilac chrome soft. | Chosen |
| Replace it with a new identity | Most room to change, at the cost of another decision round. It would retire the look approved on Nov 26. | Not chosen |
| Adopt GitHub's Primer look | Feels native next to GitHub, but borrowed, and out of place for Azure DevOps work. | Dropped |

**Home structure.** Seven candidate structures were ranked, and a seeded roll (`seed:fe8c15524e5a3bca`) chose which three to show the requester:

| Option | Trade-offs | Outcome |
| --- | --- | --- |
| Control room: an Overview dashboard, with a page per run | The best at-a-glance view. Every action means leaving the page, and the Overview can come to repeat the runs list; the cap on Runs in flight below prevents that. | Chosen |
| Floor register: one grouped list, where a run opens beneath its row | The closest to today. An open run pushes the rest of the list off screen. | Not chosen |
| Production line: runs as rows across lifecycle stations, with a side pane | Shows where all the work sits, but cells compress pieces into counts. | Not chosen; its station strip lives on the run page |

The other four candidates weren't dealt: a queue with a detail pane, an attention inbox beside a live activity rail, a kanban board by state, and a repository-first workbench.

**Repository switching**

| Option | Trade-offs | Outcome |
| --- | --- | --- |
| A scope picker in the top bar | Narrows every page at once and scales to many repositories. Switching takes two clicks, and a forgotten scope could hide work; the scope rules below prevent that. | Chosen |
| Repositories listed in the rail | One click, with a count per repository. The rail grows by a row per repository. | Not chosen |
| Repository chips on each page | Always visible, but costs a row on every page and gets crowded past about six repositories. | Not chosen |

**Visibility**

| Option | Trade-offs | Outcome |
| --- | --- | --- |
| Only your own runs | Today's rule; no roles needed. | Chosen |
| Everyone's runs on repositories you can read, controlling only your own | A team lead could watch the whole floor, but today's scoping rule would change. | Not chosen |
| Roles: leads see and stop anyone's runs | The most enterprise-like option and the most work. Acting on another person's run would still use their GitHub grant. | Not chosen |

## The shell

![Overview at 1440 × 900 with sample data](2026-11-28-portal-control-room/overview.png)

```text
┌───────────────┬──────────────────────────────────────────────────────────────────────┐
│ ▣ Software    │ [All repositories ▾] [Search runs, issues, pull requests…  Ctrl K]   │
│   Factory     │                   ● Live · 3 s ago   3 need you   ≥ 46.2 credits  SI │
├───────────────┼──────────────────────────────────────────────────────────────────────┤
│ Overview      │ Page title  context line             [page controls] [New issue]     │
│ Runs        3 │                                                       [Start run]    │
│ Issues     27 │                                                                      │
│ Pull requests │                                                                      │
│ Insights      │                                                                      │
│ Factory       │                                                                      │
│  Skills    12 │                                                                      │
│  MCP servers  │                                                                      │
│  Settings     │                                                                      │
│ d690a20 · …   │                                                                      │
└───────────────┴──────────────────────────────────────────────────────────────────────┘
```

**Rail.** It is 208px wide and runs the full height, with labels at every supported width.

- Overview, Runs, Issues, Pull requests and Insights, then a **Factory** group with Skills, MCP servers and Settings.
- Runs shows how many runs need the person, in amber. Issues and Pull requests show their open counts in the current scope, muted. The other counts are muted tabular figures.
- The foot shows build provenance and a one-line summary, such as "3 repositories · 1 Copilot account".
- The current page gets the violet fill and a 2px rule on its left edge. Hover uses the fill alone.

**Top bar.** It is 44px tall, in the lilac header colour.

- The scope picker, then search. On the right: freshness, the needs-you pill, credits this week and the account menu (account, Copilot account, sign out).
- The needs-you pill counts runs with at least one pending item, across every repository whose access is checked. While any repository is unchecked, it reads "≥ 3" and names the unchecked repositories on hover. Selecting it opens Runs › Needs you across all repositories, clearing the scope and any other filters.
- Credits this week reads "≥ 46.2" when any session hasn't reported. Selecting it opens Insights.

**Repository scope.** The requester chose the picker. Its behavior is *(designer's call)*:

![The scope picker, open](2026-11-28-portal-control-room/scope-picker.png)

- **Options:** All repositories; then each connection with its provider mark and a short status ("2 need you", "3 running", "no runs"); then "Connect a repository".
- **Reach:** it narrows Overview, Runs, Issues, Pull requests and Insights. Skills, MCP servers and Settings aren't tied to a repository, so they ignore it.
- **Persistence:** the scope lives in the URL (`?repo=`) and is remembered for the browser session. The default is All repositories. A shared link resolves only against the reader's own connections. An unknown value falls back to All, with a notice.
- **Visibility:** when narrowed, the picker turns violet and the page's context line says "catalog-api only". A narrowed Overview or Runs page also says "2 more need you in other repositories", with a link that clears the scope.
- **Keys:** R opens it, and Ctrl K also lists repositories.
- **Under All,** Issues and Pull requests become one list with a Repository column, and Sync covers every repository in scope.

**Page anatomy.** Every page has:

- a 20px title and a short context line;
- page controls (filters, date range) on the left;
- primary actions (New issue, Start run) on the right.

There's no hero section and no repeated brand.

## Overview

The Overview answers three questions in one look: what needs me, what is moving, and what did it cost? It is a summary, never the full list. Its modules follow the chosen sketch *(designer's call)*:

1. **Summary strip** of six cells:
   - runs in flight, with a 7-day sparkline and how many sessions are working;
   - runs that need you, with the oldest wait;
   - PRs opened, with the change from the previous period;
   - PRs merged, plus those closed unmerged;
   - credits, marked "≥" with the number of sessions that haven't reported;
   - median credits per merged PR, with its sample size.
2. **Needs you** lists every pending item, so one run can appear more than once. The pill and the rail count runs instead. Item types:
   - **Decisions:** Plan approval, Question and Held CI.
   - **Actions:** Retry planning, Retry piece, Retry review, Recheck, Reconnect and Check access, which appears once per repository whose access is unchecked.

   Each row shows the run, what is needed and its age, plus one primary action that opens that exact item on the run page (Review plan, Answer, Recheck, and so on). A factory-managed session's question can be answered in place. A GitHub-managed session's question opens on GitHub, because the factory can't read it. Only decisions are amber; actions use the neutral outline with explicit words. When the scope hides items, a row says how many there are and links to them.
3. **Runs in flight** shows up to 8 runs, closest to done first, with stage, a pieces bar, credits and age. "All runs" opens Runs. The cap keeps the Overview from becoming the list.
4. **Credits by day** for the period. Today is shaded as partial, with a note when totals are a lower bound.
5. **Models used:** each model's share of measured credits, by role.
6. **Where agents struggled:** counts, each linking to a filtered Runs list:
   - runs that used every review round;
   - failed checks on agent PRs;
   - questions agents asked;
   - plans sent back for changes;
   - retries;
   - stalls.

   These are measured signals, not judgments.

**Date range:** This week (the default), Last 7 days, Last 30 days or Custom. The range applies to modules 1, 4, 5 and 6. Needs you and Runs in flight always show the current state.

**States:**

- On first load the module frames appear with skeleton rows.
- A failed first read shows Retry, never zeros.
- Stale data keeps the last good values, marked "Stale since 12:52".
- With no connections, the page says "Connect a repository" and links to Settings.
- With no runs, it says "Start a run from an open issue" and links to Issues.

**Narrow windows:** below a 1280px window the two columns stack. The summary strip comes first, then Needs you and Runs in flight, then the three insight modules side by side. At 1080 × 720 the summary strip and Needs you stay above the fold.

## Runs

Runs is the full list of the person's runs in scope. It replaces Active Sessions and #17's Active runs pane. Active Sessions' attention counts become the Needs you group and the top bar pill.

- **Groups:** Needs you, Ready to merge, Working, Waiting, then Done today (collapsed). Within a group, runs closest to done come first, and their order stays stable between refreshes. A Finished filter shows the history of terminal runs.
- **Columns:**
  - the run's issue number and title;
  - the repository, under All;
  - state, with its family colour and words;
  - a pieces bar with one segment per piece, filled or outlined by state, beside a count of pieces that are ready or merged, such as "2/3";
  - PRs open and merged;
  - checks, as n of m;
  - credits;
  - age;
  - one action.
- **Filters,** each with a count: state family, repository (when the scope is All), work mode, model, "has failed checks" and "used every review round". Search by title or number. Sort by age, credits or last event.
- **Saved views** keep a name, filters, sort and column choice. They're personal, stored in the browser for now, and shareable as a URL. A view shows a "modified" marker after changes *(designer's call)*.
- **Bulk Stop:** selecting rows (X, or the checkbox column) shows a bulk bar with Stop runs. Its confirmation repeats the count, the filter and what stopping does, for example "Stop 4 runs matching Working · web-portal?" *(designer's call)*.
- **Rows:** a row opens the run page. Rows in Needs you also show the primary action for their oldest pending item inline (Review plan, Answer or Recheck), with "+1 more" when the run has others.
- **Density:** compact rows of about 32px.

Runs, the run page and the run modules on the Overview arrive after #17 merges. Today's tasks aren't shown as runs: they exist only in the developer trial, so a bridge isn't worth building *(designer's call)*.

## Run page

![Run page at 1440 × 900 with sample data](2026-11-28-portal-control-room/run-page.png)

The URL is `/runs/{runId}`, with `#piece-2`, `#session-…` and `#event-…` anchors.

**Header.** A breadcrumb ("Runs / #43"), the issue number and title, and the state chip. Then the actions: Open issue, Open in GitHub (the session or the PR), and Stop run in red. The line beneath shows the repository, work mode, who started the run and when, and the implementer and reviewer models.

**Station strip.** Plan, Approve, File, Build, Review, Merge.

- Finished stations are green, with a short fact: "v2 approved", "by you · 1 h 4 m ago", "3 sub-issues".
- The current station is blue. A station waiting on the person is amber. Future stations are hollow.
- Build, Review and Merge also show how many pieces are at that station.

**What needs you** is pinned above everything else. The run's pending items are listed oldest first, each with its own anchor (`#pending-…`), so a Needs you row opens the exact item. With one item, it is shown expanded. With several, the first is expanded and the rest show one line each.

Decisions are amber:

- **Plan approval:** the plan summary and revision ("Revision 2 of 3"), with Approve plan, Request changes… (which requires a note) and Reject (red, confirmed). Approve says what comes next: "Files 3 sub-issues as you, then starts up to 3 implementers." If the plan changed after the page loaded, the decision is refused and the page says "Plan changed, review again". This is #17's `409 PLAN_REVISION_CHANGED`.
- **Question,** for a factory-managed session: the piece and role asking, the question, its age, a reply box and Send answer. The box says "Answering resumes the session and uses credits." Open session links to GitHub. The person types the answer, so this isn't the factory answering on their behalf, which #17 rules out *(designer's call)*.
- **Question,** for a GitHub-managed session: "Copilot is waiting for you on GitHub", with Open session. The agent tasks API returns no agent output, so the factory can't show the question.
- **Held CI with workflow changes:** the PR and the reason, with a link to approve it on GitHub.

Actions use the neutral outline. They cover every blocker in #17:

- **Planning needs a retry:** the planner failed, or returned an invalid plan twice. The card shows the planner's summary and offers Retry planning, which resumes the planner or starts a new one. Revision numbering continues, and the 3-revision limit still applies. Reject and Stop run stay available.
- **Piece needs a retry:** the implementer failed (with the error GitHub reported), or a prerequisite PR was closed without merging, so the pieces that depend on it stay blocked. Retry piece acts only once the old session is terminal.
- **Review needs a retry:** the reviewer session failed. Retry review starts a new reviewer on the current head.
- **Reconnect:** the grant that expired, with a link to Settings.
- **Recovery:** the effect, on a piece or on the whole run, whose outcome is unknown, with Recheck.

A piece that has used every review round isn't blocked: #17 makes it "ready with open findings". It shows as "Ready · 2 open findings" in Pieces, and the findings stay listed there for the person's PR review.

**Tabs.** Pieces is the default once pieces exist; Plan is the default while planning or waiting for approval.

- **Pieces:** each piece's number, title and sub-issue, state, PR and checks, review state and round ("Changes requested · round 1 of 2"), credits, and one action (Open PR, Retry piece or Retry review). A blocked piece says what it waits for, such as "Starts after #62 merges". An unavailable action is disabled and gives the reason in visible text.
- **Plan:** every revision, with its pieces, scope, acceptance checks and dependencies, plus:
  - the plan checks: at most 6 pieces, no dependency cycles, acceptance checks on every piece;
  - who decided each revision, and when;
  - the feedback that led to the next revision.

  Plan text is model output, labelled as the planner's proposal. Comparing two revisions shows added, removed and changed pieces *(designer's call)*.
- **Sessions:** role, model and effort, state, start time, last event, credits (or "—") and a link to GitHub.
- **Activity:** event summaries, newest first, each with a permalink. Events include turns starting and ending, tool categories, state changes, verdicts, checks, merges and your own actions. Filter by piece, role or kind. There are no transcripts or prompts. GitHub-managed runs show "Status from GitHub, 12 s ago" instead of a live feed.
- **Cost:** credits by role, session and model, with premium requests listed separately. Each value names its source: GitHub's report, the SDK sample, or not reported.

**Side column** (300px):

- **Cost:** the total marked "≥", per-role bars, and how many sessions haven't reported.
- **Capacity:** implementer slots, review rounds per piece and plan revisions.
- **Skills and tools** attached to the run.

**Actions on a working run:**

- **Steer** (factory-managed runs only): "Send guidance" on a working piece, with the same cost note *(designer's call; #17 resumes sessions for follow-ups)*.
- **Stop run** opens a confirmation stating what stopping does: it stops scheduling, cancels queued work and asks active sessions to stop. It never closes issues or PRs (#17).

**Narrow windows:** below a 1280px window, the side column moves below the tab content *(designer's call)*.

## Issues

- **The list:** every issue in scope, with search and filters (assignee: anyone, me or unassigned; has a run; label). Under All there's a Repository column, and Closed is a state filter rather than a separate page.
- **Open in place:** a row opens in place (the violet open row) to show the description, comments and the issue's run, if any. The identity's signature interaction stays here.
- **Starting a run:** Start run uses the defaults. The gear opens Configure run (#17): work mode, implementer model and effort, a reviewer model from another family, and the run's skills. Unavailable choices are disabled, with the reason.
- **New issue:** repository (preselected when scoped), title, body (Markdown) and labels. Choose Create, or Create and start run. The issue is created with the person's own grant *(designer's call; needs the Issues: write permission #17 adds)*.
- **Sync:** for one repository when scoped, otherwise for every repository in scope. Each repository's last sync time is shown.

## Pull requests

- **The list:** every PR in scope, with:
  - the PR and its repository;
  - provenance (Mine, Factory or Others, as today);
  - the run and piece behind it;
  - the branch;
  - checks as n of m;
  - the review verdict at the current head commit, with the reviewer's model family;
  - held-CI status;
  - age, and merged or closed.
- **Filters:** provenance, state (open, merged, closed unmerged), has failing checks and waiting on you.
- **Workflow changes:** when a PR's workflow runs need the person because it changes workflow files, the row shows the reason and links to GitHub.

## Insights

Insights replaces Statistics. Statistics' current numbers move here, labelled by connection name.

- **Date range:** 7 days, 30 days, 90 days or custom, with typed shortcuts (`7d`, `30d`, `MTD`) *(designer's call)*. The scope applies.
- **Throughput:** runs started and completed; PRs opened, merged and closed unmerged.
- **Cost:**
  - credits over time;
  - credits by repository, model and role;
  - median credits per merged PR, with its sample size;
  - premium requests, listed separately.
- **What worked and where agents struggled:**
  - review rounds used per piece;
  - plans sent back;
  - questions asked;
  - failed checks on agent PRs;
  - retries;
  - time spent waiting on the person, which doesn't count as agent time.
- **Models and skills:** each model's share of runs and credits, by role. Skills attached to runs, with those runs' outcomes, shown as counts. The page never claims a skill caused an outcome.
- **Display rules:** every chart has a table view. Partial periods are shaded, and missing data shows "—".

## Skills

- **Ownership:** each person has their own skills. Only their own runs use them, and nobody else can see or attach them.
- **What a skill is:** an instruction package with a name, a description and Markdown instructions. It is attached to roles (planner, implementer, reviewer) and to repositories (all, or a selection). Each run records the version it used *(designer's call; #17 keeps role instructions in the factory)*.
- **List:** name, description, roles, repositories, enabled, runs that used it this week, last edited.
- **Actions:** create, edit, duplicate, disable and delete. Delete is confirmed and names the runs that used the skill; runs already in flight keep the version they started with.
- **Per run:** Configure run can add or remove skills for one run. Settings holds the defaults.
- **Capability:** skills reach sessions as part of the role instructions. Loading skills natively in a cloud session isn't proven, so the UI doesn't claim it.

## MCP servers

- **Ownership:** each person has their own MCP servers, with their own secrets. Only their own runs use them.
- **List:** name, transport (HTTP or a local command), endpoint, tools found at the last test, roles and repositories, enabled, and the last test result.
- **Actions:** create, edit, test connection, disable and delete (confirmed).
- **Test connection** runs a bounded MCP handshake over HTTPS: `initialize`, then the `initialized` notification, then `tools/list`, each with a short timeout and a response size limit. It then lists the tools found *(designer's call)*.
  - **Destinations:** public addresses only. The factory resolves the host once and rejects loopback, link-local, private and other non-public ranges. It then pins the connection to the address it validated, so a later DNS answer can't send it elsewhere. A server on a private network can't be tested from the factory.
  - **Redirects** are refused. Credentials are attached only after the destination passes validation.
  - **No local commands:** the factory never runs repository or tool code on its own host. A local-command server is stored for cloud sessions and shows "Can't be tested here".
- **Secrets** go into the factory's credential store under the person's account. They're never shown again after saving and never reach the browser.
- **Availability:** until cloud sessions are proven to accept per-session MCP servers, the page says so at the top. Attaching a server to a run stays disabled and shows that reason.

## Settings

Existing flows keep their behavior. Their routes may move under `/settings`.

- **Connections:** connect, reconnect or disconnect a repository; its last sync; and the GitHub App permissions each work mode needs (#17). This replaces "Manage connections" in today's workbench.
- **Copilot:** linked accounts, the default account, the model catalog and quota, and run defaults: work mode, implementer and reviewer models, effort and default skills.
- **Account:** identity, keyboard shortcuts and sign out.
- **Factory** (owner only): setup, browser pairing and the GitHub App.

## Live updates, freshness and access

- **Transport:** the factory pushes changes to open pages over one same-origin event stream (server-sent events, *designer's call*). Without the stream, a visible page polls the existing read endpoints.
- **In-place updates:** events update values in place. Rows keep their positions while the person's focus or pointer is in the list, so a live reorder can't move a different run under a click. A "3 updates" chip re-sorts the list on request.
- **Highlight:** a changed value is highlighted briefly, for at most 600ms, and not at all under reduced motion.
- **Freshness** shows on every live surface and in the top bar: "Live · 3 s ago", "Polled · 12 s ago", "Stale since 12:52" or "Unavailable".
- **No state from events alone:** a state change still waits for evidence from the provider, as #17 requires. An event only tells the page to read again.
- **Access checks:** while the person has a portal tab open, the factory checks each connected repository's access about every 10 minutes. That keeps the [internal API's](2026-11-26-internal-api-design.md) 15-minute rule intact without blanking the page. A successful #17 run poll counts as a check. Reading a page never renews access by itself.
- **One repository at a time:** a repository whose access lapses drops out of lists and totals, and shows "Check access" in the scope picker and on affected pages, with a button that runs the check. Everything else stays. Totals name their coverage, for example "2 of 3 repositories". This replaces the internal API rule that one unverified connection fails the whole cross-repository summary.
- **Stale isn't unverified:** "Stale since 12:52" means a read failed briefly, so the last good values stay on screen. "Check access" means the grant lapsed, so the values are withheld.

## Commands and keyboard

- **Ctrl K** opens the command palette. It can jump to a page, a repository, a run (by number or title), an issue or a PR. It can also run actions such as Start run on #47, New issue, Switch repository or Stop run; Stop run still asks for confirmation.
- **Global keys:** `/` focuses search and R opens the repository scope. G followed by O, R, I, P or N goes to Overview, Runs, Issues, Pull requests or Insights. `?` lists all shortcuts.
- **In lists:** J and K move, Enter opens, X selects, Space opens an issue in place and Esc closes it. These keys work only while a list has focus.
- **Character-key shortcuts:** the global single-character shortcuts (`/`, R, the G sequences and `?`) can be turned off, or set to require a modifier key, in Settings › Account. This meets WCAG 2.1.4, so speech-input users don't trigger navigation by accident.
- **Safety:** no single key approves, rejects, stops or deletes anything. Those actions need a click, or a confirmation dialog.

## Status families

| Family | Look | Run states | Piece states | Session states |
| --- | --- | --- | --- | --- |
| Needs your decision | Amber fill and ink, with a label | `awaiting_approval` | A piece blocked on your answer (#17's `waiting_for_user` blocker) | `waiting_for_user` |
| Needs your action | Neutral outline with explicit words | `needs_attention` (for example "Planning needs a retry"), `needs_auth`, `needs_recovery` | `needs_recovery` | — |
| Working | Blue fill and ink | `planning`, `filing`, `working` | `implementing`, `in_review`, `revising` | `queued`, `in_progress` |
| Ready | Green fill and ink | `ready_for_review`, `waiting_for_merge` ("Merge #61 to continue") | `ready`, including "Ready · 2 open findings" | — |
| Done | Green ink, no fill | `completed` | `merged` | `completed` |
| Waiting | Slate fill and ink | `stopping` ("Stopping · 2 sessions still running on GitHub", linking each one) | `filed`, `blocked` (with the reason) | `idle` |
| Stopped | Slate ink, no fill | `stopped`, `rejected` | `closed` | `cancelled` |
| Failed | Red fill and ink | `failed` | `failed` | `failed`, `timed_out` |
| Unknown | Dashed outline, muted ink | Any unverified or unrecognized state | Same | Same |

Both "needs your" families appear in Needs you, but only decisions are amber. That keeps DESIGN.md's rule that amber means a person owes an answer. A held CI run with workflow changes is a decision too, so it's amber in Needs you. A PR waiting for the person to merge it is Ready, not Needs you: review and merge remain the team's job, so the factory doesn't sound the alarm for it *(designer's call)*.

| Token | Fill | Ink | Mark |
| --- | --- | --- | --- |
| Amber (existing) | `#fff0d7` | `#81410e` | `#c27a1a` |
| Blue (new) | `#e8eefa` | `#234a8c` | `#2f5fa7` |
| Green (new) | `#e3f1e7` | `#1d6738` | `#2f7d4a`: filled when merged, outlined when ready |
| Slate (new) | `#eef0f5` | `#4b5370` | `#6c7390`, outlined |
| Red (existing) | `#fce8ea` | `#bc2634` | `#bc2634` |

The builder verifies that each ink-on-fill pair reaches 4.5:1 and adjusts the ink, not the meaning, if one falls short.

Marks that carry meaning (status marks, pieces-bar segments, chart series) reach 3:1 against their background and their neighbours. Where two marks sit side by side, a 1–2px gap or border separates them. Shape carries state as well as colour: a pieces bar fills merged and working segments, outlines ready and waiting ones, and sits beside a count of pieces that are ready or merged, such as "2/3". Its accessible name lists each piece's state.

## Visual identity: Production Proof, grown

**Keep** everything in the Nov 26 DESIGN.md:

- the palette's roles;
- amber only for decisions owed, and red for actions with consequences;
- violet selection;
- flat ruled records with one-pixel dividers, and shadows only on overlays;
- 4px corners;
- Segoe UI and tabular numerals;
- light only;
- the violet row that opens a record in place.

**Reconcile** the drift *(designer's call)*. The approved Nov 26 values replace the shipped drift because they are the recorded system: Action Indigo `#413a9d` (not `#583796`), canvas `#f7f8fd`, ink `#242949`, divider `#d4d7e8` and control stroke `#8387a8`.

**Add:**

- **Status families,** as above.
- **A chart palette:** indigo `#413a9d` for the main series, then blue `#2f5fa7`, violet `#7c74d6` and slate `#737a96`. Each reaches at least 3.9:1 against white. Use at most four series, each labelled directly, with 1px gaps between adjacent segments. Partial periods use a light fill with a dashed indigo outline.
- **A type scale.** Font stack: Segoe UI, Aptos, Calibri, -apple-system, BlinkMacSystemFont, sans-serif.

  | Role | Size · weight · line height |
  | --- | --- |
  | Page title | 20px · 680 · 1.25, −0.02em |
  | Summary figure | 22px · 680 · 1.2, tabular |
  | Section title | 14px · 700 · 1.4 |
  | Body, compact | 13px · 400 · 1.4 |
  | Body, roomy | 14px · 400 · 1.5, 72ch measure |
  | Label (chips, column heads) | 12px · 600–650 · 1.4 |
  | Mono (references, SHAs, provenance) | 12px Consolas · 1.4 |

  Nothing is smaller than 12px, so the old 11px provenance becomes 12px. The 24px headline retires along with the repeated brand title.
- **Two density levels:**

  | Level | Used for | Text | Controls | Cells |
  | --- | --- | --- | --- | --- |
  | Compact | Lists, tables, queues, the rail | 13px | 28px | 5px × 12px, rows of about 32px |
  | Roomy | Plans, review findings, issue bodies, settings forms | 14px | 32px | 8px × 12px, 72ch measure |

- **Spacing:** 4, 6, 8, 12, 16 and 24px.
- **Shell measurements:** a 208px rail, a 44px top bar, and page padding of 12–14px vertically by 16–18px horizontally.
- **Icons:** one 16px stroke set (1.5px strokes, rounded joins) for the rail and actions, plus the GitHub and Azure DevOps marks. An icon never appears without an accessible name. The builder picks the set.
- **Motion:** state changes take 120–160ms, easing out. Live values get their brief highlight. There's no entrance animation, and no motion at all under reduced motion.
- **Live behavior:** values change in place and rows don't jump. This idea came from the seeded round's split-flap board, adopted as behavior, not as a look.

DESIGN.md will be regenerated from the built portal once the build finishes, so it records what actually ships. Until then, this section is the target.

## Honest data

- **Unknown is never zero.** Unreported usage shows "—". A total that includes silent sessions reads "≥ 46.2 · 3 not reporting".
- **One source per session.** Each session's usage comes from GitHub's report when GitHub has one, otherwise from the SDK sample, and never from both, as #17 requires. Totals add sessions' values in the same unit and keep each value's source. Premium requests and AI credits remain separate units.
- **Gaps stay visible.** Partial periods are shaded, and empty, stale and unavailable remain distinct. A total that leaves out a repository says so, for example "2 of 3 repositories".
- **Times:** relative under a day ("12 m", "1 h 12 m"), then "Nov 28, 12:52" in local time. Hovering shows the exact UTC time from the `time` element.
- **Model output says so.** Plans, findings and questions are labelled, for example "Planner's proposal" or "Reviewer findings".
- **Limits** state whether they're enforced or advisory.

## Accessibility

- **Standard:** WCAG 2.2 AA.
  - Text contrast is at least 4.5:1, including chip ink on its fill.
  - Marks that carry meaning reach 3:1 against their background and neighbours, as described under Status families.
  - Focus uses the existing 2px Link Blue outline with a 2px offset.
  - Targets are at least 24px.
- **Not colour alone:** every status chip carries words, pieces bars differ by shape as well as colour, and every icon has a name.
- **Announcements:** changes to the needs-you count and to the pinned items are announced politely. Routine value changes aren't.
- **Charts and keyboard:** every chart has a table. The keyboard reaches every control, and the command palette works with screen readers.
- **Reflow:** at 320 CSS px wide, for example a 1280px window at 400% zoom, content reflows to one column with no horizontal page scrolling. Below 768 CSS px the rail collapses behind a menu button in the top bar, and wide tables scroll inside their own frames. This is a zoom requirement, not a designed mobile layout.

## Performance

These budgets are *designer's calls*, measured on a mid-range laptop over a local network.

- **Overview:** first meaningful render in under 1 s.
- **Route changes:** under 300 ms with cached data.
- **Interaction:** feedback within 100 ms, and a pushed event on screen within 1 s.
- **Bundle:** keep the initial JavaScript within 1.5× today's 173 KB minified bundle by loading Insights, Skills and MCP servers on demand.
- **Lists:** lists over 200 rows virtualize, and live updates never shift the layout, thanks to fixed column widths.
- **Connections:** one event stream per tab, and no polling while the tab is hidden.

## What this design needs beyond #17

#17 ships first, as designed and with its own screens. This design then replaces those screens: its launch control, its Active runs pane, and its changes to Active Sessions and Statistics. The data below comes in follow-up migrations and routes after #17 merges, under #17's rules for reserving, confirming and recovering effects.

| Need | Used by |
| --- | --- |
| A runs read model across repositories, including finished runs, with needs-you counts and facets | Overview, Runs, the needs-you pill, Insights |
| Every plan revision, with its decision and feedback, in the run detail (#17's `GET /api/runs/{id}` returns only the current and previous revisions) | Plan tab, revision comparison |
| A stored run event log with stable IDs, roles, kinds and timestamps | Activity tab and its permalinks, friction counts, time waiting on the person |
| Usage samples over time, per session | Credits by day, Insights, cost per merged PR |
| Skills and effort on run start, with the skill version recorded; default skills and effort in run defaults | Configure run, Skills, Settings |
| Personal skill and MCP server stores, with MCP secrets in the credential store | Skills, MCP servers |
| An answer effect that resumes a factory-managed session, plus Steer in the same family | Question card, Send guidance |
| Access checks while a portal tab is open, and availability per connection in cross-repository reads | Every scope-aware page |
| An event stream endpoint | Live updates |

## Dependencies and capability gates

| Capability | Depends on | Until it's available |
| --- | --- | --- |
| Runs, plans, pieces, review rounds, work modes | #17 merging, then the needs above | #17's own screens |
| New issue and filed sub-issues | Issues: write (in #17's permission set) | New issue is disabled, with the reason |
| Event stream | The new endpoint | Visible pages poll the existing reads |
| Overview and Insights aggregates (median per merged PR, friction counts) | The runs read model and the event log | The module shows "—" and "Not measured yet" |
| Skills | Role instructions (#17) and the skill store | Available as instructions; native loading isn't claimed |
| MCP servers in cloud sessions | A proof that cloud sessions accept them | The library is editable; attaching a server is disabled, with the reason |
| Answers and Steer | The answer effect, for factory-managed sessions only | GitHub-managed sessions link to GitHub |

## Delivery order

Building starts after #17 merges, so the two efforts never rewrite the same components at once. Each step ships on its own, but only once what it needs exists. Every screen it replaces, #17's included, keeps working until then *(designer's call)*.

| Step | Ships | Needs first | Replaces |
| --- | --- | --- | --- |
| 1 | Product truth and identity: refresh PRODUCT.md, write the surface brief's direction contract, add the tokens, status families, density levels and type scale, fix the Statistics repository names | Nothing | Nothing; restyles today's pages |
| 2 | The shell: rail, top bar, scope picker, command palette and freshness. Settings moves under the rail. Today's pages and #17's screens render inside it, and the needs-you pill waits for step 3 | Access checks and availability per connection | The header tabs |
| 3 | Runs and the run page together, with the needs-you pill. Question cards link to GitHub until step 7 | The runs read model, every plan revision in the run detail, and the stored event log | Active Sessions and #17's Active runs pane |
| 4 | The Overview. A module without data shows "Not measured yet" | Step 3, plus usage samples over time | The home view |
| 5 | Issues and Pull requests as scope-aware lists, New issue, and Configure run without skills | Issues: write for New issue | Today's workbench and #17's launch control |
| 6 | Insights | Usage samples over time and the friction counts | Statistics |
| 7 | Answers and Steer for factory-managed runs | The answer effect | The links to GitHub on question cards |
| 8 | Skills and MCP servers. Skill choices join Configure run and the Settings defaults; attaching MCP servers stays gated | Personal skill and MCP stores, and skills recorded on run start | Nothing |
| 9 | Finish: the finish review, then DESIGN.md regenerated from the built portal | Steps 1–8 | Nothing |

## Acceptance checks

- At 1080 × 720 and 1440 × 900, no page scrolls horizontally.
- At 1080 × 720, the Overview's summary strip and Needs you are above the fold. At 1440 × 900, Needs you, Runs in flight and the charts are too.
- From any page, every needs-you item opens in at most two clicks. The needs-you count is the same on every page and in every scope, and selecting the pill clears the scope.
- When two pieces of one run wait at the same time, both items are pinned, and each Needs you row opens its own item.
- While a repository's access is unchecked, the pill reads "≥", and Needs you lists a Check access item for that repository.
- With the scope narrowed, items in other repositories are counted and linked, never silent.
- A repository whose access lapses drops out with "Check access", while the rest of the page and its totals ("2 of 3 repositories") remain.
- No screen shows 0 for an unmeasured value. Totals that include silent sessions show "≥".
- A plan decision made against a stale revision is refused, and the page explains why.
- The keyboard alone can find a run, open it, answer a factory-managed session's question and approve a plan. No single key performs a consequential action.
- A live update changes a value in place within 1 s and never moves a row that is under the focus or the pointer.
- Contrast, focus and reduced-motion checks pass for every status family, and every meaningful mark reaches 3:1.
- At 320 CSS px wide, no page scrolls horizontally; wide tables scroll inside their own frames.
- The single-character shortcuts can be turned off or set to require a modifier key.
- Nothing from another person's runs or connections appears anywhere.

## Left to the builder

- The icon set and how charts render (hand-built SVG, or a small library within the bundle budget).
- Skeleton shapes, empty-state copy, exact column widths, and breakpoints between 1080 and 1440.
- Event stream framing, reconnection and back-off.
- How friction signals are derived from stored events, within the definitions above.
- The saved-view storage format, and whether personal preferences later move to the server.
- Confirmation copy, within the rules above.

## References

- **Sketches:** the [Overview](2026-11-28-portal-control-room/overview.png), the [scope picker](2026-11-28-portal-control-room/scope-picker.png) and the [run page](2026-11-28-portal-control-room/run-page.png). All of their data is synthetic. The Overview sketch is the composition the build matches.
- **Seed:** the structure round is recorded as `seed:fe8c15524e5a3bca`, for the build's direction contract.
- **Prior art:** the patterns adopted, and where they came from, are in the [UI benchmark](../research/2026-11-28-agent-factory-ui-benchmark.md).
