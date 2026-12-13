# Portal control room

**Status:** Proposed for review. Replaces the portal's information architecture and grows the Production Proof visual identity. It is the portal's one source for UI, UX and look: it supersedes the screens in #19's UI/UX vision and replaces the interim screens from #17, #21 and #22 (see [Designs in flight](#designs-in-flight)). It's built as a stack of draft PRs on #22's branch, one per delivery step. Builds on the [portal design](2026-11-26-storage-and-container-design.md), [Active Sessions](2026-11-26-active-sessions-attention-design.md), and three open designs: [GitHub team runs](https://github.com/arolariu/software-factory/pull/17) (#17); [GitHub-native team runs](2026-11-29-github-native-runs-design.md), which revises #17's GitHub-managed work mode and lands with #22; and the [skill and MCP server stores](https://github.com/arolariu/software-factory/pull/21) (#21). Research input: the [UI benchmark](../research/2026-11-28-agent-factory-ui-benchmark.md).

## Intent

The portal was designed for one Copilot session per issue. Team runs (#17) turn each issue into a run, and [GitHub-native team runs](2026-11-29-github-native-runs-design.md) make each GitHub-managed run one pull request:

- Copilot, assigned to the issue with the run's planner model, opens a draft PR holding a plan and an ADR: `docs/plans/issue-<N>/plan.md` and `adr.md`;
- the person approves the plan, asks for changes or rejects it, here;
- Software Factory then drives the pieces one at a time with `@copilot` mentions in that PR: implement, then review, then fix rounds, with held CI approved as #17 does;
- once every piece is ready, the PR is marked ready for review, and merging it completes the run.

Only the planner's model is chosen; GitHub picks the model for Copilot's other sessions. Factory-managed runs are unavailable until GitHub lets Software Factory start Copilot cloud sessions.

Today's four screens can't carry runs, and they already feel thin. A session row shows only a repository, a title and a state, and Statistics is five numbers and two tables.

**Who it's for.** One persona: a developer, architect or team lead who starts and supervises their own Copilot work across a few repositories. In the proof of concept, an instance has exactly one such person: its instance owner, who is also its only requester. They always use a laptop at 1080 × 720 CSS pixels or larger. On a typical day they have 5 to 10 runs in flight across 3 repositories; on a busy day, about 30. At up to 6 pieces per run, each with its own implement, review and fix sessions, that can be more than 100 sessions.

**What they need to see at a glance:**

- which runs are in flight, on which issues and in what state;
- which PRs opened and closed;
- how many AI credits went where;
- which models were used, and in BYOC runs, which skills;
- what worked, and what confused the agents.

**What they need to control:**

- create issues and start runs;
- approve plans, answer questions, retry and stop running work, and steer it once GitHub allows;
- keep the instance's skills and MCP servers, and each role's default loadout for BYOC runs;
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
| Sequencing | Build now, as a stack of draft PRs on #22's branch, one per delivery step. Steps 1 and 2 start first; step 3 onward waits until GitHub-native team runs reach #22. This design replaces #22's screens and adds the data it needs in follow-up migrations. |
| Skills and MCP servers | The instance's own, edited by its owner. In the proof of concept an instance has one person, who is both its owner and its only requester (#21) |
| Precedence | This design overrides the portal design and UI in #17, #19, #21 and #22, and absorbs the behavior they decide |
| Run model | GitHub-native team runs: one pull request per run |

The requester made each decision above. Access checks and the first sequencing came after a builder review of the first draft, and the sequencing was revised when the build began. Precedence and the ownership of skills and MCP servers came after reviewing #17, #19, #21 and #22. The run model was decided in the team runs redesign. Points marked *(designer's call)* are proposals. The requester saw the earlier ones and didn't correct them; the ones added for GitHub-native runs still await their review.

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
- Skills or MCP servers per person, per repository or with team permissions. An instance has one person (#21).
- Skills or MCP servers in GitHub-managed or factory-managed runs. Those runs keep #17's role instructions (#21).
- A dark theme, theme picker, custom branding or designed mobile layouts. Zoom reflow still applies; see Accessibility.
- Push notifications, email or chat integrations.
- A kanban board, canvas or chat as the main surface.
- Agent transcripts. GitHub keeps the full log; the portal shows event summaries.
- Enforced budgets.
- Azure DevOps runs, which #17 defers. Azure DevOps repositories still appear in Issues and Pull requests. BYOC (#21) is how they'll run later.
- Editing a plan directly, scheduled or label-triggered runs, and runs across repositories (#19).

**Anti-goals.** The redesign has failed, however polished it looks, if it does any of these:

- shows anything from another person's runs or connections;
- shows unmeasured usage, missing data or an unknown state as zero, empty or running;
- lets a repository scope hide something that needs the person;
- uses amber for anything other than a decision the person owes;
- turns the Overview into a second copy of the Runs list;
- offers an action without saying what it will do, or hides why an action is unavailable;
- reorders a list under the person's cursor during a live update;
- ships a second look, such as stray purple, shadows on records or card grids for lists;
- offers a merge button, or merges anything on the person's behalf (#19);
- uses internal names, such as receipts, effects or generations, as words on screen (#19);
- puts one setting in two places, with two behaviors (#19).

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

## Designs in flight

Four open PRs also design or build portal screens. Where they differ from this design, this design wins; the behavior they decide, it absorbs.

| PR | What it brings to the portal | How this design treats it |
| --- | --- | --- |
| #17, GitHub team runs | Start run and Configure run in Open issues; an Active runs pane whose rows expand into the run view; roles and runs in Active Sessions; run counts in Statistics | Its rules are absorbed: run and piece states, blockers and ways out, held checks and Team runs. GitHub-native team runs, on #22, revise its GitHub-managed work mode. Its factory-managed rules, such as models per role, the same-family reviewer and filing sub-issues, wait until GitHub allows SDK cloud sessions. Its screens are interim. |
| #22, team runs, built | #17's screens, plus run defaults and the Team runs setting in Settings. It now also carries [GitHub-native team runs](2026-11-29-github-native-runs-design.md): one PR per GitHub-managed run, the PR and plan documents in the run view, Configure run with only the planner's model, and factory-managed runs shown as unavailable | Interim. They keep working until steps 3, 5 and 6 replace them. Its GitHub-native rules are absorbed: one PR per run, pieces one at a time, the plan documents, the new held reasons and the piece notes. Two fixes before it merges, below. |
| #19, factory architecture | `docs/ux/ui-ux-vision.md` and six mockups: header tabs (Home, Repositories, Active Sessions, Statistics, Settings), a workbench per repository with an Active runs view, an all-time credits metric, amber for retries, 14px text, 34px buttons and the drifted tokens | Superseded for screens, states and the visual language. Its stage rule, piece evidence, labels, copy rules, Configure run content and budgets are adopted, and credited where they're used. |
| #21, skill and MCP server stores | Settings pages for skills, MCP servers and default loadouts; loadouts in Configure run once BYOC exists | Its model and rules are absorbed. Its screens take this design's look, with Skills and MCP servers in the rail's Factory group. |

**Where #19 differs, and why this design's choice stands:**

| #19's vision | This design | Why |
| --- | --- | --- |
| Header tabs, and a rail for context | The rail carries navigation; the top bar carries scope, search and status | The requester chose the rail |
| A workbench per repository, where Active runs expand in place | Runs, and a page per run, across repositories, narrowed by the scope picker | The requester chose the control room and the picker |
| Active Sessions and Statistics stay | Runs, with each run's Sessions tab, and Insights replace them | One list of work and one place for measures |
| Amber for retries, as well as for decisions | Amber only for decisions, so retries are neutral actions. Both make a merge amber only while other pieces wait for it, which this design takes from #19. A GitHub-managed run's one PR never makes other pieces wait | DESIGN.md's amber rule |
| An all-time credits metric in the header | Credits this week, which opens Insights | Matches the Overview's default range |
| The shipped tokens: `#583796`, 14px body text, 34px buttons | The Nov 26 tokens, 13px compact and 14px roomy text, 28px controls | The recorded system; the drift is a bug |

**Two fixes for #22 before it merges** *(designer's call)*. Its screens will be live before this design is built, and two of their choices break the identity in the meantime:

- **The run's attention box is amber for every reason** (`.attention` in `src/web/runs/RunView.svelte`), including reconnects, rechecks and runs that have ended. `PLANNER_WAITING` is a decision. So is `PIECES_BLOCKED` while a piece's blocker is `agent_waiting`, `workflow_approval` or `deployment_approval`. The other reasons take the neutral outline, except where the reason table under Status families says otherwise: `GENERATION_ADVANCED` is Waiting, `CONNECTION_REMOVED` is Stopped, and `ISSUE_GONE` and `REPOSITORY_GONE` take the failed red.
- **Unknown values fall back to raw codes** (`src/web/runs/labels.ts`). An unrecognized run or piece state shows its enum, and an unknown reason shows "Unavailable (CODE).". They should read "Unknown state" or "Reason not recognized", with the code kept out of the sentence.

The rest of #22's look (0.86rem and 0.94rem text, UTC activity times, plain-text states) waits for step 1's tokens and step 3's run page.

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
- Runs shows how many runs need the person, styled like the pill. Issues and Pull requests show their open counts in the current scope, muted. The other counts are muted tabular figures.
- The foot shows build provenance and a one-line summary, such as "3 repositories · 1 Copilot account".
- The current page gets the violet fill and a 2px rule on its left edge. Hover uses the fill alone.

**Top bar.** It is 44px tall, in the lilac header colour.

- The scope picker, then search. On the right: freshness, the needs-you pill, credits this week and the account menu (account, Copilot account, sign out).
- The needs-you pill counts runs with at least one pending item, across every repository whose access is checked. It's amber while any of those items is a decision, and takes the neutral outline when they're all actions *(designer's call)*. While any repository is unchecked, it reads "≥ 3" and names the unchecked repositories on hover. Selecting it opens Runs › Needs you across all repositories, clearing the scope and any other filters.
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
   - runs in flight, with a 7-day sparkline and how many Copilot sessions are working, at most one per run;
   - runs that need you, with the oldest wait;
   - PRs opened, one per run, with the change from the previous period;
   - PRs merged, plus those closed unmerged;
   - credits, marked "≥" with the number of sessions that haven't reported;
   - median credits per merged PR, which is a whole run's cost, with its sample size.
2. **Needs you** lists every pending item, so one run can appear more than once. The pill and the rail count runs instead. Item types:
   - **Decisions:** Plan approval, Question, Checks approval and Deployment approval.
   - **Actions:** Retry planning, Retry piece, Retry review, Recheck, Reconnect, Turn team runs on, Stop run for a run whose PR was closed without merging, and Check access, which appears once per repository whose access is unchecked.

   There's no merge item: a run's one PR never holds up another piece. Decisions come first, then actions, each oldest first *(designer's call)*. Each row shows the run, what is needed and its age, plus one primary action that opens that exact item. Items settled in Software Factory open on the run page (Review plan, Retry planning, Recheck, and so on). Questions, held checks and deployment gates are settled on GitHub, so their actions go there, marked ↗: Open in GitHub, Review checks and Review deployment *(designer's call)*. Only decisions are amber; actions use the neutral outline with explicit words. When the scope hides items, a row says how many there are and links to them. When nothing needs the person, the module shrinks to one line, "Nothing needs you right now", shown only after a successful read (#19).
3. **Runs in flight** shows up to 8 runs, closest to done first, with stage, a pieces bar, the run's PR (draft or ready), credits and age. "All runs" opens Runs. The cap keeps the Overview from becoming the list.
4. **Credits by day** for the period. Today is shaded as partial, with a note when totals are a lower bound.
5. **Models used:** each model's share of measured credits, by role, as GitHub reports it for each session. Only the planner's model is chosen, so the module marks it "chosen" and the others "picked by GitHub". A session whose model GitHub doesn't report counts as "Not reported", never as a guess *(designer's call)*.
6. **Where agents struggled:** counts, each linking to a filtered Runs list:
   - runs that used every review round;
   - failed checks on agent PRs;
   - questions agents asked;
   - plans sent back for changes;
   - sessions that strayed from their request: no changes, plan documents edited after approval, or a review that changed code *(designer's call)*;
   - retries;
   - stalls.

   These are measured signals, not judgments.

**Date range:** This week (the default), Last 7 days, Last 30 days or Custom. The range applies to modules 1, 4, 5 and 6. Needs you and Runs in flight always show the current state.

**States:**

- On first load the module frames appear with skeleton rows.
- A failed first read shows Retry, never zeros.
- Stale data keeps the last good values, marked "Stale since 12:52".
- On a new instance, a short checklist leads the page until each step is done: connect a repository, link Copilot, Sync, and start a first run (#19). Each step links to where it's done.

**Narrow windows:** below a 1280px window the two columns stack. The summary strip comes first, then Needs you and Runs in flight, then the three insight modules side by side. At 1080 × 720 the summary strip and Needs you stay above the fold.

## Runs

Runs is the full list of the person's runs in scope. It replaces Active Sessions and the Active runs pane from #17 and #22. Active Sessions' attention counts become the Needs you group and the top bar pill.

- **Groups:** Needs you, Ready for review, Working, Waiting, then Recently finished (collapsed): the runs that ended in the last 7 days, each with its outcome, such as "Completed · PR #79 merged", "Stopped", "Plan rejected" or "Failed · the issue no longer exists" (#19). Within a group, runs closest to done come first, and their order stays stable between refreshes. A Finished filter shows the history of terminal runs.
- **Stages:** above the list, one line of counts by station (Plan, Approve, Build, Review, Merge) doubles as a filter (#19). The run page defines which station a run is at.
- **Columns:**
  - the run's issue number and title;
  - the repository, under All;
  - state, with its family colour and words;
  - a pieces bar with one segment per piece, filled or outlined by state, beside a count of pieces that are ready or merged, such as "2/3";
  - the run's PR, with Draft, Ready for review, Merged or Closed;
  - checks on the PR's head, as n of m;
  - credits;
  - age;
  - one action.
- **Filters,** each with a count: state family, repository (when the scope is All), work mode, model, "has failed checks" and "used every review round". Search by title or number. Sort by age, credits or last event.
- **Saved views** keep a name, filters, sort and column choice. They're personal, stored in the browser for now, and shareable as a URL. A view shows a "modified" marker after changes *(designer's call)*.
- **Bulk Stop:** selecting rows (X, or the checkbox column) shows a bulk bar with Stop runs. Its confirmation repeats the count, the filter and what stopping does, for example "Stop 4 runs matching Working · web-portal?" *(designer's call)*.
- **Rows:** a row opens the run page. Rows in Needs you also show the primary action for their oldest pending item inline (Review plan, Open in GitHub, Recheck or Stop run), with "+1 more" when the run has others.
- **Density:** compact rows of about 32px.

Runs, the run page and the run modules on the Overview arrive with step 3, once GitHub-native team runs are on #22's branch. Today's tasks aren't shown as runs: they exist only in the developer trial, so a bridge isn't worth building *(designer's call)*.

## Run page

![Run page at 1440 × 900 with sample data](2026-11-28-portal-control-room/run-page.png)

The URL is `/runs/{runId}`, with `#piece-2`, `#session-…` and `#event-…` anchors.

**Header.** A breadcrumb ("Runs / #43"), the issue number and title, and the state chip. Then the actions: Open issue; Check GitHub status, which asks the factory to poll the run now, within the same rate budget (#19); and Stop run in red. Beneath them:

- **The run's line:** the repository, the work mode, who started the run and when, and the planner's model. Copilot's other sessions use the model GitHub picks, and the line says so.
- **The pull request line:** the run's PR, with Draft, Ready for review, Merged or Closed, then the current revision's `plan.md` and `adr.md`, linked at the head commit they were read at ("Plan v2 at a41c9e2"). Until Copilot's PR is found, it reads "Waiting for Copilot's pull request" *(designer's call)*.

**Station strip.** Plan, Approve, Build, Review, Merge. Pieces aren't filed: Copilot does them one at a time in the run's PR, so there's no File station.

- **Where a run is:** `planning` is at Plan and `awaiting_approval` at Approve. A `working` run is at Review while the piece in progress is in review, and otherwise at Build. `ready_for_review` is at Merge (#19's stage rule, one piece at a time). A run that is held, stopping or finished shows its state instead.
- Finished stations are green, with a short fact: "v2 at a41c9e2", "by you · 1 h 48 m ago".
- The current station is blue. A station waiting on the person is amber. Future stations are hollow.
- Build and Review name the piece in progress, such as "piece 2 of 3", and Review adds its round. Merge names the PR and whether it's still a draft.

**What needs you** is pinned above everything else. The run's pending items are listed oldest first, each with its own anchor (`#pending-…`), so a Needs you row opens the exact item. With one item, it is shown expanded. With several, the first is expanded and the rest show one line each.

Decisions are amber:

- **Plan approval:** the plan summary and revision ("Revision 2 of 3"), links to `plan.md` and `adr.md` at the revision's head commit, and Approve plan, Request changes… (which opens a note field in place, and requires a note) and Reject (red, confirmed). After the third revision, only Approve plan and Reject remain (#17, #19).
  - Each button says what comes next. Approve: "Notes your approval on PR #84, then asks Copilot to implement piece 1 of 3." Request changes: Copilot revises the plan documents in the same PR. Reject: the run ends, and the PR is left to you.
  - When the PR also changes files outside the plan documents, the card warns above the buttons, "This pull request also changes 2 files outside the plan documents", and links the PR's files (GitHub-native team runs).
  - If the plan changed after the page loaded, the decision is refused and the page says "Plan changed, review again". This is #17's `409 PLAN_REVISION_CHANGED`.
- **Question:** Copilot is waiting for you on GitHub, in the planner's session or a piece's. GitHub doesn't return the question to Software Factory, so the card can't show it. It names who is asking (the planner, or the piece) and when, and Open in GitHub links the PR or Copilot's session, where the person answers. A waiting planner keeps being checked, so planning carries on by itself once its turn ends (#17). Answering here waits for SDK cloud sessions; see [Dependencies and capability gates](#dependencies-and-capability-gates).
- **Checks approval:** a workflow run is held for approval at the head of the run's PR, and the factory won't approve it. Either the PR changes files under `.github/workflows/` (#17), its changed files couldn't all be read, or GitHub refused the factory's approval (#22). The card names the piece in progress, gives the reason, for example "Workflow changes need your approval on GitHub", and links the PR's checks. It clears once nothing on the head is held for approval.
- **Deployment approval:** a workflow run on the run's PR waits at a deployment gate, which the factory never approves (#17). It's a decision only when GitHub's pending-deployments read says the person can approve it; the card then names the environment and links the run. Otherwise the piece is Waiting, with "Waiting for production's reviewers on GitHub" *(designer's call)*.

Actions use the neutral outline. They cover every blocker in #17 and in GitHub-native team runs:

- **Planning needs a retry:** the planner failed, Copilot's PR wasn't found within 10 minutes, the plan was invalid twice, or Copilot left `plan.md` unchanged when asked to revise it. The card shows the reason and offers Retry planning, which asks Copilot again in the run's PR, or assigns it again when there's no PR. An unchanged plan isn't a revision. Revision numbering continues, and the 3-revision limit still applies. Reject and Stop run stay available.
- **Piece needs a retry:** Copilot's session for the piece failed (with the error GitHub reported), no session took up the request within 10 minutes, or the session made no changes. Retry piece acts only once the old session is terminal, and asks Copilot to implement the piece again (#17). Later pieces wait, because a piece never starts past a blocked one.
- **Review needs a retry:** the review session failed, or its review file was missing or invalid. Retry review asks Copilot for the review again, as a new round, on the current head.
- **Reconnect:** the grant that expired or was revoked, with a link to Settings. When the connection now belongs to a different account, the card says "Reconnect the account that started this run".
- **Recovery:** the change on GitHub, such as a mention or marking the PR ready for review, that Software Factory couldn't confirm, for a piece or for the whole run, with Recheck.
- **A change GitHub refused:** the factory tries a change at most three times, and only while it's proven not to have happened (#17). The card then names the change and GitHub's error, and offers the retry that applies.
- **Team runs are turned off:** the instance owner turned off team runs, or this run's work mode, in Settings › Factory. The run is held and resumes where it was once they're back on (#17). The card links that setting.
- **Pull request closed:** the run's PR was closed without merging. The run can't go on without it, so the card offers only Stop run (GitHub-native team runs).

A piece that has used every review round isn't blocked: #17 makes it "ready with open findings". It shows as "Ready · 2 open findings" in Pieces, and the findings stay listed there for the person's PR review. A piece whose last round's review also changed code is ready too, with that note.

**Tabs.** Pieces is the default once pieces exist; Plan is the default while planning or waiting for approval.

- **Pieces:** pieces have no sub-issue or PR of their own: Copilot does them one at a time, in plan order, in the run's PR. Each row shows the piece's number, title, state and note; its review state and round ("Changes requested · round 1 of 2"); the checks at its last head; credits; and one action (Open review, Open in GitHub, Retry piece or Retry review). Open review opens the piece's latest review file on GitHub *(designer's call)*. A waiting piece says what it waits for, such as "Waiting for piece 2". Checks read "4/4 passed", "3/4 · 1 pending", "Held: changes `.github/workflows/ci.yml`" or "Waiting for deployment approval". A piece that became ready without checks says "No checks", or "Checks pending" when the bounded wait ran out, so it never looks verified when CI never ran (#17). An unavailable action is disabled and gives the reason in visible text.
  - **States in words:** Waiting for piece 2; Implementing; In review (round 1 of 2); Revising; Waiting for you on GitHub; Ready; Ready · 2 open findings; Failed; Needs recovery (#19).
  - **Notes:** facts Software Factory found by comparing the PR's head before and after each session (GitHub-native team runs). "Copilot made no changes" blocks the piece, with Retry piece. "The plan documents changed after approval" and "The last review also changed code" are informational. A note sits on its own line under the piece, in muted text, and is never amber *(designer's call)*.
  - **Evidence in place:** a piece row opens in place, as the violet open row, to show its chain of evidence: each request Software Factory posted to Copilot (implement, review or fix), each session with what it changed and a link to its task, the checks at each head, each review round with its review file, verdict and findings (severity, path and summary), and the piece's notes (#19).
- **Plan:** every revision, with its pieces, scope, acceptance checks and dependencies, plus:
  - the head commit it was read at, with `plan.md` and `adr.md` linked there;
  - how many files outside the plan documents the PR changed by then, when any did;
  - the plan checks: at most 6 pieces, no dependency cycles, acceptance checks on every piece;
  - who decided each revision, and when;
  - the feedback that led to the next revision.

  Plan text is model output, labelled as the planner's proposal. The plan's Mermaid diagrams render on GitHub, so the tab links to them rather than drawing them. Comparing two revisions shows added, removed and changed pieces *(designer's call)*.
- **Sessions:** Copilot's sessions, one row each: role and piece, the model as GitHub reports it, state, start time, last event, credits and a link to its Copilot task on GitHub. One task can hold several sessions. States read Queued, Working, Idle, Waiting for you, Done, Failed, Timed out, Cancelled or Unverified (#19). Sessions that need the person, or are working, come first; the rest follow, newest first.
- **Activity:** event summaries, newest first, each with a permalink. Events include each request posted to Copilot, sessions starting and ending, what each session changed, state changes, verdicts, checks, the PR marked ready for review, its merge, and your own actions. Filter by piece, role or kind. There are no transcripts or prompts. GitHub-managed runs show "Status from GitHub, 12 s ago" instead of a live feed.
- **Cost:** credits by role, session and model, with premium requests listed separately. Each value names its source: GitHub's report, or not reported. A task that holds several sessions counts once, as [Honest data](#honest-data) describes.

**Side column** (300px):

- **Cost:** the total marked "≥", per-role bars, and how many sessions haven't reported.
- **Progress:** the piece in progress ("2 of 3"), the review rounds it has used, and the plan revisions used.
- **Loadouts,** for BYOC runs only: each role's pinned skill and tool versions, with declared tools marked "declared, not verified" (#21). Other runs have no loadouts, so the block is absent.

**Actions on a working run:**

- **Steer** isn't offered. Guiding a working session needs SDK cloud sessions, which GitHub doesn't allow yet; see [Dependencies and capability gates](#dependencies-and-capability-gates).
- **Stop run** opens a confirmation stating what stopping does: Software Factory posts no further requests to Copilot, waits for a running session to end, and the run is stopped. It never closes issues or PRs, so the run's PR stays as it is (#17).

**Narrow windows:** below a 1280px window, the side column moves below the tab content *(designer's call)*.

## Issues

- **The list:** every issue in scope, with search and filters (assignee: anyone, me or unassigned; has a run; label). Under All there's a Repository column, and Closed is a state filter rather than a separate page.
- **Open in place:** a row opens in place (the violet open row) to show the description, comments and the issue's run, if any. The identity's signature interaction stays here.
- **Starting a run:** Start run uses the defaults, and the gear opens Configure run, below (#17).
- **No second run:** an issue with a run in flight, or that is a piece of one, shows "Run #43 in flight" or "Piece of run #43", linking the run, where Start run would be (#17's `RUN_ALREADY_ACTIVE` and `PIECE_OF_ACTIVE_RUN`).
- **New issue:** repository (preselected when scoped), title, body (Markdown) and labels. Choose Create, or Create and start run. The issue is created with the person's own grant *(designer's call; needs the Issues: write permission #17 adds)*.
- **Sync:** for one repository when scoped, otherwise for every repository in scope. Each repository's last sync time is shown.

**Configure run** is a dialog. #17, #19 and GitHub-native team runs fix its content and order; the layout follows the identity:

```text
Configure run · #42 Fix pagination on large imports
  Work mode    (•) GitHub-managed    Copilot plans, builds and reviews in one pull request; you approve the plan here.
               ( ) Factory-managed   GitHub doesn't let Software Factory start Copilot cloud sessions yet.
               ( ) BYOC              Needs a runner, which isn't available yet.
  Planner      [Claude Sonnet 5 ▾]   Writes plan.md and adr.md in a draft pull request.
               After the plan, Copilot's work in the pull request uses the model GitHub picks.
  Limits       Up to 6 pieces, one at a time, 3 plan revisions, 2 review rounds per piece
  Usage        Uses your Copilot quota. Usage appears as it's measured.
                                                                    [Cancel]  [Start run]
```

- **Work modes:** each carries its one-line trade-off. A disabled one says why in words, such as "Copilot can't be assigned in this repository" or "Turned off in Settings › Factory" (#19). Factory-managed stays disabled, with the words for `CLOUD_SESSIONS_UNAVAILABLE`, until GitHub allows SDK cloud sessions.
- **Models:** only the planner's model is chosen, for the assignment that writes the plan. GitHub takes no model for `@copilot` mentions, so the effort, implementer and reviewer pickers are hidden, and a note says what GitHub uses instead. The picker starts on the run default from Settings › Copilot. Only models valid for the work mode and account are offered, and everything is checked again at start (#17).
- **BYOC:** the third work mode, disabled with "Needs a runner, which isn't available yet" until a runner exists (#21). Once it's available, choosing it shows each role's loadout, filled in from the defaults and editable for this run only. GitHub-managed and factory-managed runs show no loadouts (#21).
- **Limits** come from #17's run options, and they're enforced. A GitHub-managed run does one piece at a time.
- **Leaving:** Cancel or Escape discards the choices and returns focus to the gear (#19).

## Pull requests

- **The list:** every PR in scope, with:
  - the PR and its repository;
  - provenance (Mine, Factory or Others, as today);
  - the run behind it. A GitHub-managed run has exactly one PR, which holds its plan documents and every piece's work;
  - the branch;
  - checks as n of m;
  - for a run's PR, its pieces' review state, such as "2 of 3 pieces approved";
  - held checks: workflow runs awaiting the person's approval, or a deployment gate;
  - age, and draft, ready, merged or closed.
- **Reviews are per piece, inside the PR:** each round is a review file Copilot commits under `docs/plans/issue-<N>/reviews/`, ending with its verdict. A run's PR row opens in place to list them by piece and round, each linked at the commit it reviewed *(designer's call)*.
- **Filters:** provenance, state (draft, ready, merged, closed unmerged), has failing checks and waiting on you.
- **Checks approval:** when a PR's held workflow runs need the person's approval, the row says why and links to GitHub.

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
- **Models and skills:** each model's share of runs and credits, by role, as GitHub reports it, with the planner's chosen model marked. Skills in BYOC runs' loadouts, with those runs' outcomes, shown as counts; until a BYOC run exists, the module says no run has used a skill yet. The page never claims a skill caused an outcome.
- **Display rules:** every chart has a table view. Partial periods are shaded, and missing data shows "—".

## Skills

#21 designs the skill store; this design gives it its pages. #21 places them in Settings; here they're a rail page in the Factory group, at `/settings/skills` *(designer's call)*.

- **Ownership:** the instance's skills, which only the instance owner edits (#21). In the proof of concept, that's the one person who uses the instance.
- **Where skills go:** only into BYOC runs, through loadouts. GitHub-managed and factory-managed runs keep #17's role instructions and get nothing from the store (#21). Until a runner exists, the page says so at the top.
- **What a skill is:** an [Agent Skills](https://agentskills.io/specification) package: a `SKILL.md` with a name and a description, plus optional files. The name never changes. A save that changes anything makes a new version, and versions never change; saving unchanged content keeps the existing version (#21).
- **Built-ins:** `factory-planner`, `factory-implementer`, `factory-reviewer` and `factory-merger` ship with each release, marked "built-in · release 0.3.0". They're read-only: they can't be edited, deleted or given a version by upload, and a release only adds versions to them. Duplicate makes an editable copy (#21). The optional merger skill can be selected in an implementer loadout and is suitable for a future BYOC resolver; BYOC runs and resolver loadout delivery are not yet implemented. It adds no loadout role and the owner controls the final merge.
- **List:** name, description, "built-in" or the latest version ("v4 · edited 2 h ago"), the default loadouts that use it, and whether it's archived. Upload… and New skill sit in the page header.
- **Detail:** a version picker, the files, and the history, with each version's note, author and time. Compare shows two versions side by side. Archive, or Restore once archived, is always offered, as #21's routes allow; a built-in offers Duplicate in place of Edit and Delete. For the instance's own skills, Edit is always offered, and Delete only while no default loadout references the skill and no run has pinned it; otherwise Delete is disabled and names what holds it.
- **Upload:** a single `SKILL.md`, or a folder picked in the browser. Uploading a name that already exists adds a version, after the owner confirms. A built-in's name is refused, with the reason: the owner renames the uploaded skill, or duplicates the built-in.
- **Editor:** the frontmatter fields, the body with a sanitized Markdown preview, and the file list. `allowed-tools` shows as advisory, because only a loadout grants tools. A save based on an older version is refused (`409 SKILL_CHANGED`), and the editor offers to compare.
- **Untrusted text:** skill text never renders as HTML. Invisible and bidirectional-control characters are flagged, because they can hide instructions from a reader (#21).

## MCP servers

#21 designs the MCP server store. Here it's a rail page in the Factory group, at `/settings/mcp-servers` *(designer's call)*.

- **Ownership:** the instance's servers, which only the instance owner edits (#21). Like skills, they reach only BYOC runs.
- **What a server is:** a versioned definition, either **local** (a command, its arguments, environment and timeout, started only inside a runner's microVM) or **remote** (an HTTPS URL, headers and a timeout). The built-in `software-factory` server holds the factory's own tools for agents, which a runner will serve.
- **List:** name, local or remote with its target, tools ("12 tools · 1 changed, review"), secrets ("1 of 1 set"), and "Incomplete" when a server can't be chosen. Import JSON… and New server sit in the page header.
- **Import:** `mcpServers` JSON, as the Copilot CLI and SDK write it. Before anything is saved, a preview shows each server, the values that will become secrets, and any name clashes.
- **Secrets:** settings hold `${NAME}` references, and the values go into the vault. A value is never shown again and never reaches the browser. The page shows whether each secret is set, the target it's confirmed for and when it changed. When a new version changes the target, each secret must be confirmed again, or replaced, before it's sent anywhere. Until then the server is incomplete.
- **List tools,** for remote servers only, reads the server's tools now. It follows #21's guard: HTTPS only, no redirects, no private, loopback or link-local destination (checked on the address it actually connects to), and bounded in time and size. Secrets are attached only after that check passes. The result lists the tools added, removed or changed since the accepted listing, and **Accept listing** makes them choosable. A server on a private network can't be listed from the factory.
- **Declared tools:** for a local server, or a remote one the factory can't reach, the owner types the tool names, shown as "declared, not verified".
- **No local commands:** the factory never starts a local server or runs a skill's script on its own host, not even to list tools.

## Settings

Existing flows keep their behavior. Their routes may move under `/settings`.

- **Connections:** connect, reconnect or disconnect a repository; its last sync; and the GitHub App permissions each work mode needs (#17). This replaces "Manage connections" in today's workbench.
- **Copilot:** linked accounts, the default account, the model catalog and quota, and run defaults: the work mode and the planner's model. Models are picked from the default account's enabled models. A saved model that the catalog no longer lists stays selectable, marked "Not in the catalog". An account that needs reauthorization says so, with Reconnect (#22). The implementer and reviewer defaults, and each role's effort, matter only to factory-managed runs, so they stay hidden while those are unavailable *(designer's call)*.
- **Default loadouts (BYOC),** after the run defaults: each role's skills and tools. The `software-factory` tools a role can't work without are locked. A role with more than 25 tools gets a warning. **Preview resolved loadouts** shows the exact versions, tools and secret status a BYOC run would get now, or what would stop it (#21).
- **Account:** identity, keyboard shortcuts and sign out.
- **Factory** (owner only): setup, browser pairing, the GitHub App, and **Team runs**: off, factory-managed only, or both work modes, which is the default. Turning them off holds the runs in flight, which resume where they were once they're back on (#17, #22). While GitHub doesn't allow SDK cloud sessions, the default offers GitHub-managed runs, and factory-managed only offers none and says so: "Factory-managed only (no runs until GitHub allows cloud sessions)".

## Live updates, freshness and access

- **Transport:** the factory pushes changes to open pages over one same-origin event stream (server-sent events, *designer's call*). Without the stream, a visible page polls the existing read endpoints.
- **In-place updates:** events update values in place. Rows keep their positions while the person's focus or pointer is in the list, so a live reorder can't move a different run under a click. A "3 updates" chip re-sorts the list on request.
- **Highlight:** a changed value is highlighted briefly, for at most 600ms, and not at all under reduced motion.
- **Freshness** shows on every live surface and in the top bar: "Live · 3 s ago", "Polled · 12 s ago", "Stale since 12:52" or "Unavailable". When the stream drops, the page keeps what it has and, after a short pause, says "Reconnecting… live updates are paused" until it catches up (#19).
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
| Needs your decision | Amber fill and ink, with a label | `awaiting_approval`; `needs_attention` while any of its pending items is a decision | A piece whose Copilot session waits for you on GitHub (the `agent_waiting` blocker), or that waits on checks you must approve or a deployment you can approve | `waiting_for_user` |
| Needs your action | Neutral outline with explicit words | `needs_attention` while its pending items are all actions (for example "Planning needs a retry" or "The pull request was closed without merging"); `needs_auth`; `needs_recovery` | `needs_recovery`, and a piece that needs a retry | — |
| Working | Blue fill and ink | `planning`, `working` | `implementing`, `in_review`, `revising` | `queued`, `in_progress` |
| Ready | Green fill and ink | `ready_for_review` | `ready`, including "Ready · 2 open findings", "Ready · No checks" and "Ready · Checks pending" | — |
| Done | Green ink, no fill | `completed` | The pieces of a completed run, whose work merged with its PR *(designer's call)* | `completed` |
| Waiting | Slate fill and ink | `stopping` ("Stopping · Copilot's session is still running on GitHub", linking it); `needs_auth` while it catches up after a reconnect; `needs_attention` with no pending item, because only someone else can move it | `pending` ("Waiting for piece 2"), and a piece that waits on others, such as "Waiting for production's reviewers on GitHub" | `idle` |
| Stopped | Slate ink, no fill | `stopped`, `rejected` | — | `cancelled` |
| Failed | Red fill and ink | `failed` | `failed` | `failed`, `timed_out` |
| Unknown | Dashed outline, muted ink | Any unverified or unrecognized state | Same | Same |

Factory-managed runs, unavailable until GitHub allows SDK cloud sessions, add states that GitHub-managed runs never reach: `filing` (Working), `waiting_for_merge` (Needs your decision, as "Merge needed"), and pieces that are `filed` or `blocked` (Waiting), `merged` (Done) or `closed` (Stopped).

Both "needs your" families appear in Needs you, but only decisions are amber. That keeps DESIGN.md's rule that amber means a person owes an answer. Held checks the factory won't approve, and a deployment the person can approve, are decisions too, and so is a question Copilot asks on GitHub. A run that's ready for review stays Ready and out of Needs you: its PR is reviewed and merged at the team's pace *(designer's call)*.

**One rule for a held run's family.** A held run's family follows its pending items, so its chip, its Runs group, Needs you and the pill always agree. Any decision makes it Needs your decision; otherwise any action makes it Needs your action; with neither, it's Waiting, because only someone else can move it *(designer's call)*.

**Why a run needs the person.** #17, #22 and GitHub-native team runs give each held run a reason code, and some ended runs keep theirs. Each code maps to a family, one line of words and one way out, so a reason is never amber by default and never shows as a raw code. `PIECES_BLOCKED` follows the rule above:

| Reason | Run state | Family | Words | Way out |
| --- | --- | --- | --- | --- |
| `PLANNER_WAITING` | `needs_attention` | Needs your decision | "The planner is asking you something" | Open in GitHub, and answer Copilot there |
| `PLAN_INVALID`, `PLANNING_FAILED` | `needs_attention` | Needs your action | "Planning needs a retry" | Retry planning |
| `PLAN_UNCHANGED` | `needs_attention` | Needs your action | "Copilot didn't change the plan" | Retry planning, which asks Copilot again |
| `PIECES_BLOCKED` | `needs_attention` | From its pieces' items, by the rule above | "The piece in progress needs you", or "Waiting for others on GitHub" when no item is the person's | The piece's own item |
| `RUNS_DISABLED` | `needs_attention` | Needs your action | "Team runs are turned off" | Open Settings › Factory |
| `PULL_CLOSED` | `needs_attention` | Needs your action | "The pull request was closed without merging" | Stop run, the only action offered |
| `EFFECT_FAILED` | `needs_attention` | Needs your action | "GitHub refused a change", naming it | The retry that applies |
| `EFFECT_UNCERTAIN` | `needs_recovery` | Needs your action | "Software Factory couldn't confirm a change on GitHub", naming it | Recheck |
| `REAUTH_REQUIRED`, `ACCESS_LOST` | `needs_auth` | Needs your action | "Reconnect to continue this run" | Reconnect |
| `ACCOUNT_CHANGED` | `needs_auth` | Needs your action | "Reconnect the account that started this run" | Reconnect |
| `GENERATION_ADVANCED` | `needs_auth` | Waiting | "Catching up after the reconnect" | None needed; it clears by itself once the reconnect is verified |
| `CONNECTION_REMOVED` | `stopped` | Stopped | "The repository was disconnected, so the run stopped" | None; the run has ended |
| `ISSUE_GONE`, `REPOSITORY_GONE` | `failed` | Failed | "The issue no longer exists" or "The repository is no longer available" | None; the run has ended |
| Any other code | As reported | Unknown | "Needs you · reason not recognized", with the code in small mono text for support | Open issue; Stop run stays available |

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

- **Unknown is never zero.** Unreported usage shows "—", named "Not yet measured" on hover and to screen readers. A total that includes silent sessions reads "≥ 46.2 · 3 not reporting". A queued session has no usage yet, so it isn't counted as not reporting (#19).
- **Usage per task.** Usage comes from GitHub's report for each Copilot task. GitHub may run several of a run's sessions in one task, so that task's usage counts once. Where a figure is split by role, piece or session, a shared task's share reads "shared by 3 sessions" instead of a guessed split *(designer's call)*. Totals add values in the same unit and keep each value's source. Premium requests and AI credits remain separate units.
- **Models say who chose them.** Only the planner's model is chosen. Every other session shows the model GitHub reports for it, marked as GitHub's pick, or "Not reported" *(designer's call)*.
- **No estimates.** The portal never converts usage into money and never fills a gap (#19).
- **Gaps stay visible.** Partial periods are shaded, and empty, stale and unavailable remain distinct. "No open issues" appears only after a successful empty read; a failed read says what failed and offers Retry (#19). A total that leaves out a repository says so, for example "2 of 3 repositories".
- **Times:** relative under a day ("12 m", "1 h 12 m"), then "Nov 28, 12:52" in local time. Hovering shows the exact UTC time from the `time` element.
- **Model output says so.** Plans and findings are labelled, for example "Planner's proposal" or "Reviewer findings".
- **Errors say what happened and what to do next,** for example "Repository access was denied. Reconnect it in Settings." or "The plan changed while you were reading. Review v3." (#19).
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
- **Structure:** landmarks for the rail, the top bar and the work area, and a skip link to the work area (#19).
- **Reflow:** at 320 CSS px wide, for example a 1280px window at 400% zoom, content reflows to one column with no horizontal page scrolling. Below 768 CSS px the rail collapses behind a menu button in the top bar, and wide tables scroll inside their own frames. This is a zoom requirement, not a designed mobile layout.

## Performance

These budgets are *designer's calls*, measured on a mid-range laptop over a local network. The bundle and data budgets are #19's.

- **Overview:** first meaningful render in under 1 s.
- **Route changes:** under 300 ms with cached data.
- **Interaction:** feedback within 100 ms, and a pushed event on screen within 1 s.
- **Bundle:** the shell and the Overview load at most 80 KB of gzipped JavaScript; the whole portal is 57.7 KB today. The run page is its own chunk of at most 60 KB gzipped, loaded on demand, as are Insights, Skills and MCP servers. CSS stays within 10 KB gzipped.
- **Data:** lists page at 50 rows by default, summary reads stay under 20 KB, and no read returns a whole repository.
- **Lists:** a list showing more than 200 rows virtualizes, and live updates never shift the layout, thanks to fixed column widths.
- **Connections:** one event stream per tab, and no polling while the tab is hidden. Returning to the tab triggers one refresh (#19).

## What this design needs beyond #17 and #21

#22 builds #17's screens, as GitHub-native team runs revise them. This design then replaces those screens: Start run and Configure run, the Active runs pane and its run view, and the changes to Active Sessions, Statistics and Settings. The data below comes in follow-up migrations and routes on top of #22, under #17's rules for reserving, confirming and recovering effects.

| Need | Used by |
| --- | --- |
| A runs read model across repositories, including finished runs, with needs-you counts and facets | Overview, Runs, the needs-you pill, Insights |
| Every plan revision in the run detail, with its decision, feedback, head commit and count of files outside the plan documents (#22's run detail returns only the current and previous revisions) | Plan tab, revision comparison |
| A stored run event log with stable IDs, roles, kinds and timestamps, including each request posted to Copilot and what each session changed | Activity tab and its permalinks, friction counts, time waiting on the person |
| Usage samples over time, per Copilot task | Credits by day, Insights, cost per merged PR |
| Each session's model as GitHub's tasks API reports it, beside the model Software Factory asked for | Models used, the Sessions tab, Insights |
| #21's skill and MCP server stores, default loadouts and their preview, with MCP secrets in the vault | Skills, MCP servers, Settings › Copilot |
| Access checks while a portal tab is open, and availability per connection in cross-repository reads | Every scope-aware page |
| GitHub's pending deployments for a held workflow run, including whether the person can approve them (Actions: read, within #17's Actions: write) | Deployment approval items |
| An event stream endpoint | Live updates |

## Dependencies and capability gates

| Capability | Depends on | Until it's available |
| --- | --- | --- |
| Runs, plans, pieces, review rounds, work modes | #17 merging, with GitHub-native team runs from #22, then the needs above | #17's screens, as #22 builds them |
| New issue | Issues: write (in #17's permission set) | New issue is disabled, with the reason |
| Event stream | The new endpoint | Visible pages poll the existing reads |
| Models as GitHub reports them | Each session's model from the tasks API | Sessions after the plan show "Picked by GitHub", without a model name |
| Overview and Insights aggregates (median per merged PR, friction counts) | The runs read model and the event log | The module shows "—" and "Not measured yet" |
| Skills and MCP servers in runs | BYOC, and a runner, in its own design after #21 | The libraries and default loadouts can be edited and previewed. No run receives them |
| BYOC work mode | A runner | Configure run shows BYOC disabled, with the reason. Runner setup and health pages come with the runner design |
| Factory-managed work mode | SDK cloud sessions, which GitHub doesn't allow yet | Configure run shows it disabled with "GitHub doesn't let Software Factory start Copilot cloud sessions yet" (`CLOUD_SESSIONS_UNAVAILABLE`), and Settings' factory-managed only offers no runs |
| Answers and Steer | SDK cloud sessions, then an answer effect that resumes a session with the person's words | Every question links to GitHub, and Steer isn't offered |

## Delivery order

The build is a stack of draft PRs on #22's branch, one per step, each based on the step it needs. Steps 1 and 2 go first. Step 3 onward waits until GitHub-native team runs reach #22, so the two efforts don't rewrite the run screens at once. Each step ships on its own, but only once what it needs exists. Every screen it replaces, including #22's, keeps working until then *(designer's call)*. Step 7 is deferred until GitHub allows SDK cloud sessions, and no other step waits for it.

| Step | Ships | Needs first | Replaces |
| --- | --- | --- | --- |
| 1 | Product truth and identity: refresh PRODUCT.md, write the surface brief's direction contract, add the tokens, status families, density levels and type scale, fix the Statistics repository names, and mark #19's UI/UX vision as superseded for screens, states and look, pointing here | Nothing | Nothing; restyles today's pages |
| 2 | The shell: rail, top bar, scope picker, command palette and freshness. Settings moves under the rail. Today's pages and #22's screens render inside it, and the needs-you pill waits for step 3 | Access checks and availability per connection | The header tabs |
| 3 | Runs and the run page together, with the needs-you pill. The run page shows the run's PR and plan documents, and question cards link to GitHub | The runs read model, every plan revision in the run detail, and the stored event log | Active Sessions, and #22's Active runs pane and run view |
| 4 | The Overview. A module without data shows "Not measured yet" | Step 3, plus usage samples over time | The home view |
| 5 | Issues, and Pull requests with one PR per run, as scope-aware lists; New issue; and Configure run with the planner's model | Issues: write for New issue | Today's workbench, and #22's Start run and Configure run |
| 6 | Insights | Usage samples over time and the friction counts | Statistics, with #22's runs figures |
| 7 | Deferred until GitHub allows SDK cloud sessions: answers in place, and Steer, for sessions the factory creates | SDK cloud sessions, then the answer effect | The links to GitHub on question cards |
| 8 | Skills, MCP servers and default loadouts, as #21 defines them, in this design's look. BYOC stays disabled in Configure run | #21's stores and their routes | #21's own Settings screens, if they shipped first |
| 9 | Finish: the finish review, then DESIGN.md regenerated from the built portal | Steps 1–6 and 8 | Nothing |

## Acceptance checks

- At 1080 × 720 and 1440 × 900, no page scrolls horizontally.
- At 1080 × 720, the Overview's summary strip and Needs you are above the fold. At 1440 × 900, Needs you, Runs in flight and the charts are too.
- From any page, every needs-you item opens in at most two clicks. The needs-you count is the same on every page and in every scope, and selecting the pill clears the scope.
- When a run has more than one pending item, each is pinned, and each Needs you row opens its own item.
- While a repository's access is unchecked, the pill reads "≥", and Needs you lists a Check access item for that repository.
- With the scope narrowed, items in other repositories are counted and linked, never silent.
- A repository whose access lapses drops out with "Check access", while the rest of the page and its totals ("2 of 3 repositories") remain.
- No screen shows 0 for an unmeasured value. Totals that include silent sessions show "≥".
- A plan decision made against a stale revision is refused, and the page explains why.
- A GitHub-managed run's page links its one PR, and `plan.md` and `adr.md` at the revision's head commit. No piece shows a sub-issue or a PR of its own, and a revision whose PR changed files outside the plan documents says how many.
- A run that is ready for review stays out of Needs you and the pill. A run whose PR was closed without merging offers only Stop run.
- A run held only by deployment gates that other people must approve shows as Waiting, and neither Needs you nor the pill counts it.
- Every reason code in the reason table shows in its family, with its words and way out. An unrecognized code shows as Unknown and never in amber.
- An issue with a run in flight, or that is a piece of one, never offers Start run. Its row links the run instead.
- No GitHub-managed or factory-managed run shows skills, MCP servers or loadouts. Until a runner exists, BYOC appears only disabled, with its reason.
- Until GitHub allows SDK cloud sessions, the factory-managed work mode appears only disabled, with its reason, and no page offers Steer or a reply box.
- No MCP server secret value appears anywhere once it's saved.
- The keyboard alone can find a run, open it, follow a question's link to GitHub, and approve a plan. No single key performs a consequential action.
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
- **Designs in flight:** [#17](https://github.com/arolariu/software-factory/pull/17) (GitHub team runs), [#19](https://github.com/arolariu/software-factory/pull/19) (factory architecture and the UI/UX vision), [#21](https://github.com/arolariu/software-factory/pull/21) (skill and MCP server stores, and BYOC) and [#22](https://github.com/arolariu/software-factory/pull/22) (team runs, built, now carrying [GitHub-native team runs](2026-11-29-github-native-runs-design.md)).
