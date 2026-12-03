# UI/UX vision: the Software Factory portal

**Status:** Proposed, 2026-11-28. This is the target experience for the proof of concept (PoC): GitHub repositories only, with runs in both work modes.

It extends the shipped workbench from #9 and #11, and the portal sketches in the [GitHub team runs design](../superpowers/specs/2026-11-28-github-team-runs-design.md#portal). How the portal is built, and how it talks to the server, is recorded in [ADR 0002](../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md) and [ADR 0005](../adr/0005-how-the-parts-connect.md).

The product facts come from the existing designs and the requester's own earlier direction. Everything this document adds to them is a proposal:

- Home;
- the run page and **Configure run**;
- the attention rules;
- the live behavior;
- the budgets.

## Who it's for

- **The requester.** A developer or lead who points the factory at GitHub repositories they can access and hands it issues. In the PoC, an instance has exactly one requester: its instance owner.

  They come to the portal on a laptop, between other work, to make decisions:

  - approve a plan;
  - answer a blocker;
  - open a finished pull request.

  They don't come to watch agents type.
- **The team.** Never opens the portal. They meet the factory's work on GitHub, as sub-issues and draft PRs authored by the requester.
- **The operator.** Never needs the portal. They issue the one-time setup code from a terminal on the host, and keep the backups and the vault key. The instance owner enters that code at `/setup`, signs in, and owns the instance settings.

## What it's for

The portal turns an issue into draft pull requests that are ready for review, with as few human decisions as possible, each one well informed.

The PoC portal succeeds when:

- the requester spends minutes deciding, not hours supervising;
- nothing reaches GitHub without the requester's approved plan;
- every state on screen can be traced to evidence on GitHub.

## Principles

1. **Decisions come first.**
   - The first thing on screen is what needs the requester: a plan to approve, a PR to review, Copilot waiting for an answer, a reconnect, a recovery.
   - Each item has exactly one verb.
   - Everything else is secondary.
2. **Two gates, both human: the plan and the merge.**
   - The factory never merges and never shows a merge button.
   - The verb on finished work is **Review PR**, which opens GitHub.
3. **Evidence, not narration.**
   - Every state says where it came from and how old it is.
   - Stale, unavailable and empty are different states.
   - Unknown usage is never shown as zero.
4. **GitHub stays the home of code.**
   - The portal shows coordination: plans, pieces, sessions, review rounds, checks and cost.
   - Code, diffs and full session logs open on GitHub.
5. **Calm density.**
   - One ruled list per view, with rows that open in place.
   - No card grids, no hero numbers.
   - Color carries meaning, not decoration.
6. **One vocabulary.** Run, plan revision, piece, session, review round and work mode appear in the UI exactly as the [glossary](../../GLOSSARY.md) defines them. Internal names such as receipts, effects and generations never do.
7. **Stay small.**
   - The PoC has six destinations.
   - A new feature joins an existing view before it gets its own.
   - Each setting has one home and one kind of control.

## What the portal offers in the PoC

| Capability | Where | Status |
| --- | --- | --- |
| Claim the instance, sign in with GitHub | Setup | Built |
| Connect GitHub repositories, link Copilot, choose defaults | Settings | Built (default work mode and models Planned) |
| Browse open and closed issues and PRs with CI counts, and Sync | Repository workbench | Built |
| Start a run with defaults, or configure one | Workbench and **Configure run** | Planned |
| Approve, change or reject a plan | Run page and Home | Planned |
| Follow pieces, sessions, review rounds, checks and cost | Run page | Planned |
| Act on blockers: retry, recheck, reconnect, stop | Run page and Home | Planned |
| See what needs you across repositories | Home and the header | Planned |
| Supervise active sessions across repositories | Active Sessions | Built (roles and runs Planned) |
| Measured usage and delivered PRs over time | Statistics | Built (run counts Planned) |

## Map

The shell stays the one shipped in #11:

- a lilac header with the navigation;
- a narrow rail with context and build provenance;
- a work area with one sheet per view.

The header gains **Home**. On the right it shows two stacked metrics, as the original sketch asked: active sessions, above the all-time total of AI credits measured through the factory.

```text
[■ Software Factory]  Home (4)  Repositories  Active Sessions  Statistics  Settings        4 active sessions
                                                                                     41.6 AI credits measured
┌ rail ─────────┐┌ work area ─────────────────────────────────────────────────────────────────────────────┐
│ context       ││ page title, freshness, one primary action                                               │
│               ││ one ruled record sheet; rows open in place                                              │
│ build SHA·UTC ││                                                                                         │
└───────────────┘└─────────────────────────────────────────────────────────────────────────────────────────┘
```

| Destination | Path | Purpose |
| --- | --- | --- |
| Home | `/` | Needs your decision, runs in progress by stage, recently finished. |
| Repositories | `/connections/{id}/…` | The workbench per repository: Active runs, Open issues (the default), Active PRs, Closed PRs, Closed issues. |
| Run | `/runs/{id}` | One run: plan, pieces, sessions, review rounds, checks, cost, actions. Also reached by expanding a row in Active runs. |
| Active Sessions | `/active-sessions` | Every active Copilot session working on the requester's runs, whether the factory or GitHub started it, with its role and run. |
| Statistics | `/statistics` | Runs, delivered PRs and measured usage by week and by repository. |
| Settings | `/setup`, `/settings/…` | Setup, connections, Copilot accounts and run defaults, instance settings (instance owner only). |

The count next to **Home** is the number of items that need the requester. It turns amber only when it isn't zero.

## Screens

The mockups below are illustrations at 1440 × 900 in the shipped tokens. They fix content, order and hierarchy, not pixels. The supported minimum is a laptop window of 1080 × 720.

### Home

![Home: Needs your decision, runs in progress, recently finished](mockups/01-home.png)

**Why Home exists.** The [Active Sessions design](../superpowers/specs/2026-11-26-active-sessions-attention-design.md#approaches) deferred a separate overview, because it would duplicate Active Sessions and Statistics. Runs change that. These are decisions about runs and pieces, not about sessions, so a session list can't hold them all:

- approving a plan;
- reviewing a PR;
- approving held checks;
- merging.

So Home is the one canonical list of what needs the requester. Active Sessions keeps its strip as a filter over sessions, computed by the same server rule, so the two never disagree.

1. **Needs your decision.** One row per item, newest first, for the requester's own work only. Each row shows:
   - the kind, in words;
   - the issue or PR and the repository;
   - how long it has waited;
   - one verb, from [What needs the requester](#what-needs-the-requester).

   When nothing needs the requester, the section shrinks to one line, **Nothing needs you right now**, shown only after a successful read. A failed read says so and offers **Retry**.
2. **Runs in progress.** Counts by stage form a single line that doubles as a filter. Below it is one row per active run, showing:
   - its work mode;
   - pieces ready out of total;
   - live sessions;
   - measured credits;
   - when it last changed.

   The stages map to run states:

   | Stage | Run state |
   | --- | --- |
   | Planning | `planning` or `filing` |
   | Plan approval | `awaiting_approval` |
   | Building | `working`, while any piece is `filed`, `implementing` or `revising`, or no piece is `in_review` |
   | In review | `working`, while at least one piece is `in_review` and none is `filed`, `implementing` or `revising`. Blocked and ready pieces may remain. |
   | Ready for review | `ready_for_review` or `waiting_for_merge` |

   Runs that need a reconnect, a recovery or a retry, and runs that are stopping, show that state instead of a stage. They count only under **All**.
3. **Recently finished.** Runs that ended in the last seven days, with their outcome, for example "Completed · 3 PRs merged", "Stopped" or "Plan rejected".

On a new instance, a short checklist leads the page until each step is done: connect a repository, link Copilot, Sync, start a first run.

### Repository workbench

![Repository workbench: open issues with Start run and the gear](mockups/02-workbench-open-issues.png)

- **Views.** The views stay in this order: Active runs, Open issues (selected by default), Active PRs, Closed PRs, Closed issues. **Sync** stays beside the views, with the time of the last successful Sync.
- **Open issues.** Each eligible open issue shows **Start run**, then a gear that opens **Configure run**. The row title toggles the issue's details in place; the launch controls never do. When an issue already has an active run, is a piece of one, or has a linked PR, its row says so and links that run or PR. Its details give the reason instead of offering another run.
- **Active runs.** One row per run that hasn't ended. A row expands in place to a compact summary: state, plan revision, pieces with their PRs, and the one action that applies now. **Open run** leads to the run page.
- **Pull requests.** PR rows keep their CI count for the displayed head revision, plus provenance (**Factory**, **Mine** or **Others**) and, for factory PRs, the run that produced them.

### Start run and Configure run

![Configure run dialog with the work mode choice](mockups/03-configure-run.png)

- **Start run** uses the requester's defaults from Copilot settings.
- The gear opens a dialog, as the requester asked, with:
  - **Work mode:**
    - **Factory-managed:** the factory starts, streams and resumes each Copilot cloud session, and the sessions still run on GitHub.
    - **GitHub-managed:** GitHub starts the sessions from assigned sub-issues; follow-ups are `@copilot` mentions.

    Each option carries its one-line trade-off. An unavailable mode is shown disabled, with the reason in words. For example: "Copilot can't be assigned in this repository" or "The GitHub App needs Contents: write".
  - **Implementer:** model and reasoning effort.
  - **Reviewer:** a model from another family. When the account has no other family enabled, the dialog says the reviewer will use the same family, and the run page keeps that label beside the reviewer's model.
  - **Limits:** read-only text: up to 6 pieces, 3 at once, 3 plan revisions, 2 review rounds.
  - **Usage:** a line saying the run uses the requester's Copilot quota, and that usage appears as it's measured.
- **Cancel** or Escape discards the choices and returns focus to the gear. **Start run** submits them for this run only.

### Run page: plan awaiting approval

![Run page with plan v2 awaiting approval](mockups/04-run-plan-approval.png)

- **The header** always carries:
  - the issue (it links to GitHub);
  - the repository;
  - the state in words;
  - the work mode;
  - measured usage;
  - **Stop run**.

  While the plan awaits approval, the header also shows the chosen models and the start time. Once work begins, each session line shows its own model.
- **The plan panel** shows the plan revision ("Plan v2 · revision 2 of 3"), the planner's summary, and one row per piece: title, scope, acceptance checks and dependencies.
- **Earlier revisions** collapse into a history, each with the feedback it received.
- **Actions:**
  - **Approve plan**;
  - **Request changes…**, which opens a text field in place rather than a dialog;
  - **Reject**, which asks to confirm.

  One line beside them says what approval does next: it files the pieces as sub-issues of the parent issue on GitHub.
- After revision 3, only **Approve plan** and **Reject** remain.
- **A stale decision.** If the plan changed while the requester read it, the server refuses a decision that names the older revision. The page says a newer revision is ready and shows it.
- **Stop run** asks to confirm. The confirmation says the run:
  - stops scheduling;
  - asks active sessions to stop;
  - never closes issues or PRs.

  The run shows **Stopping** until every session has ended.

### Run page: working, factory-managed

![Run page while pieces are being built and reviewed](mockups/05-run-working.png)

- **Pieces** are the main list. Each row shows:
  - its sub-issue;
  - its state in words;
  - its draft PR;
  - checks for the PR's head: "4/4 passed", "3/4 · 1 pending", or "Held: changes `.github/workflows/ci.yml`";
  - its review round ("Round 1 of 2 · changes requested");
  - any blocker, in words.

  A piece row opens in place to show the evidence chain:

  1. the sub-issue;
  2. the implementer session;
  3. the PR;
  4. the checks;
  5. each review round with its findings (severity, path and summary);
  6. the follow-ups that were sent.
- **Sessions** show one line per session: role, piece, model, state in words, the latest activity line, measured usage, and **Open on GitHub**.
  - Sessions that need the requester, or are working, come first; the rest follow, most recent first.
  - Logs stay collapsed, and following live output is off until the requester turns it on.
- **The live indicator** reads **Live**, or after a few seconds without a connection, **Reconnecting… live updates are paused**. It's hidden while the run waits on the requester.

### Run page: GitHub-managed, blocked

![GitHub-managed run with a piece blocked on GitHub](mockups/06-run-github-managed-blocked.png)

- **No activity feed.** The page still receives change notices when the observer's polls find a change, and shows "Status from GitHub, 12 s ago" and **Open on GitHub**. **Check GitHub status** asks the observer to poll this run now, within the same rate budget.
- **Blockers name their way out:**
  - **Workflow changes need your approval on GitHub** links to the PR.
  - **Copilot is waiting for you** links to the session on GitHub. The factory never answers for the requester.
  - **Waiting for #n to merge** names the pull request the piece waits on.
- **One piece's blocker doesn't block the others.** The run waits on the requester only when every remaining piece is blocked.

### Active Sessions, Statistics and Settings

- **Active Sessions** keeps its attention strip: **Needs your answer**, **Reconnect required**, **Needs recovery**. Plans and held checks awaiting approval join the front of that group, computed by the same rule as Home. Rows gain the session's role and a link to its run.
- **Statistics** counts runs and delivered PRs, and sums measured usage per run, week and repository, keeping AI credits and premium requests apart. Each figure states its date range. Missing usage is explained, never plotted as zero.
- **Settings:**
  - **Copilot settings** gain the default work mode and default models.
  - **Connections** accepts GitHub repository URLs only.
  - **Instance settings** stay with the instance owner.

## States, words and attention

### Run states

Every run that hasn't ended appears in **Runs in progress**. The run states that need the requester also put an item in **Needs your decision**.

| Run state | Label | Home stage | The one action |
| --- | --- | --- | --- |
| `planning` | Planning | Planning | **Open run** |
| `awaiting_approval` | Plan ready for you | Plan approval | **Review plan** |
| `filing` | Filing pieces | Planning | **Open run** |
| `working` | Working | Building or In review | **Open run** |
| `waiting_for_merge` | Waiting for your merge | Ready for review | **Review PRs** |
| `ready_for_review` | Ready for review | Ready for review | **Review PRs** |
| `needs_attention` | Needs you | none | The named way out, such as **Retry planning** |
| `needs_auth` | Reconnect required | none | **Reconnect** |
| `needs_recovery` | Needs recovery | none | **Recheck** |
| `stopping` | Stopping | none | **Open on GitHub** |
| `completed`, `rejected`, `stopped`, `failed` | Completed, Plan rejected, Stopped, Failed | Recently finished | none |

### What needs the requester

The server computes every item with these rules. That keeps Home, the header count, Active Sessions and the run page in agreement. Items marked "Piece" are per piece, so one run can contribute several items. Home uses the short label; the run page states the same thing in full.

| Kind | Level | When | Home label | On the run page | The one action | Flag |
| --- | --- | --- | --- | --- | --- | --- |
| Plan approval | Run | `awaiting_approval` | Plan ready | Plan ready for you | **Review plan** | Amber |
| Copilot waiting | Piece | Its session waits for the requester | Copilot is waiting | Copilot is waiting for you | **Answer on GitHub** | Amber |
| Checks approval | Piece | A held workflow run on a PR that changes workflow files | Checks need approval | Workflow changes need your approval on GitHub | **Approve checks on GitHub** | Amber |
| Merge needed | Piece | The run is `waiting_for_merge`, this piece's PR is ready, and another piece waits for it to merge | Merge needed | Waiting for your merge | **Review PR** | Amber |
| Retry | Run or piece | Planning, an implementer or a reviewer failed, or a prerequisite PR was closed without merging | Needs you | The failure, in words | **Retry planning**, **Retry piece** or **Retry review** | Amber |
| PR ready | Piece | The piece is ready, with or without open findings, and isn't Merge needed | Ready for review | Ready for review | **Review PR** | Neutral |
| Reconnect | Run | `needs_auth` | Reconnect required | Reconnect required | **Reconnect** | Neutral |
| Recovery | Run or piece | An effect's outcome is uncertain | Needs recovery | Needs recovery, naming the effect | **Recheck** | Neutral |

### Piece and session labels

- **Pieces:** Filed, Assigned; waiting for GitHub (GitHub-managed only), Waiting for #n to merge (n is the blocking pull request), Implementing, In review (round n of 2), Revising, Ready for review, Ready with open findings, Merged, Closed, Failed, Needs recovery.
- **Sessions:** Queued, Working, Idle, Waiting for you on GitHub, Done, Failed, Timed out, Cancelled, Unverified.
- **No color alone.** A state is always a word. A dot or icon may accompany it but never replaces it.

### Freshness and failure

- **Every read view shows the time of its last successful read.**
  - A transient failure keeps the last rows, marks them stale, and offers **Retry**.
  - An authorization failure clears the affected rows and counts instead, and says how to regain access. This covers being signed out, and repository access being denied or unverified.
- **A first load shows a skeleton.** Later refreshes keep known rows visible while they load.
- **Empty and failed reads look different.** "No open issues" appears only after a successful empty read. A failed read says what failed and how to recover.
- **Errors say what happened and what to do next.** Examples:
  - "Repository access was denied. Reconnect it in Settings."
  - "The plan changed while you were reading. Review v3."

## Live behavior

[ADR 0005](../adr/0005-how-the-parts-connect.md) records the mechanism: persist first, then push over Server-Sent Events. What the requester sees:

- **The run page updates in place.**
  - New activity appears at the top of its session line.
  - A state change updates the label and announces it once to screen readers.
- **The header count and Home update from change notices.** They never need a page reload.
- **GitHub-managed run pages** update when the observer's polls find a change. They have no activity feed.
- **When the stream drops,** the page keeps what it has, shows **Reconnecting… live updates are paused** after a short debounce, and catches up when it reconnects.
- **When access ends,** the stream closes and the page clears the private rows and counts it showed, as an authorization failure on a read does.
- **If streaming is unavailable,** the page polls and says how old its data is.
- **Nothing refreshes while the tab is hidden.** Returning to the tab triggers one refresh.

## Cost and usage

- **Each session shows what GitHub or the SDK measured for it.** AI credits and premium requests stay apart: they are never added together or converted.
- **Sessions without a measurement.** A session that has run but has no measurement shows **Not yet measured**. A queued session has no usage yet and isn't counted as unmeasured.
- **A run's total** is the sum of its measured sessions, plus a count of sessions with no measurement yet. For example: "41.2 AI credits measured · 1 session not yet measured".
- **The header metric** is the all-time total of AI credits measured through the factory for the requester. Premium requests are totaled in Statistics. It isn't an account-wide bill.
- **No estimates.** The portal never converts usage into money and never fills gaps.

## Visual language

The world is **Production Proof**, the light workbench approved in #11. The vision keeps it, and the tokens in `src/web/portal.css` remain the source of truth.

| Role | Token | Value | Use |
| --- | --- | --- | --- |
| Canvas, rail, header | `--canvas`, `--rail`, `--chrome` | `#f7f6fa`, `#f0edf7`, `#ebe5f5` | Cool paper tones behind the work. |
| Record sheet | `--surface`, `--line` | `#fff`, `#ded8e8` | One ruled sheet per list; one-pixel row rules. |
| Ink | `--ink`, `--muted` | `#242036`, `#564d66` | Titles and content; supporting text. |
| Action and selection | `--action`, `--selection` | `#583796`, `#e9dff8` | Primary buttons, the current view, the open row. |
| Link and focus | `--link` | `#16598f` | Links to GitHub and the 2px focus ring. |
| Needs a human | `--question`, `--question-surface` | `#663d00`, `#fff2d6` | Only for items waiting on the requester. |
| Consequence | `--danger`, `--danger-surface` | `#88273f`, `#fff3f5` | Stop, Reject, Close, and failed states. |

- **The signature move is the proof row.** A violet row opens its source record in place without leaving the list. Runs reuse it:
  - a piece row opens its evidence chain;
  - a run row in Active runs opens its summary.
- **Type.**
  - Segoe UI, with Aptos, Calibri and system fallbacks.
  - 14px body.
  - Tabular numerals for counts, credits and times.
  - Consolas only for SHAs, session and run IDs, and file paths.
- **Shape and depth.**
  - 4px corners.
  - Flat sheets separated by rules.
  - A shadow only on surfaces that float above the workbench: popovers and dialogs.
- **Color.**
  - Amber marks an item that stops a run until the requester answers or approves. These are the amber rows in [What needs the requester](#what-needs-the-requester).
  - Ready-for-review, reconnect and recovery items stay neutral and explicit in words, as Active Sessions already does.
  - Mentions elsewhere stay neutral too, such as an issue row noting that its run's plan is ready.
  - Red means consequence: destructive actions and failures.
  - Running work uses ordinary text.
- **Motion.**
  - Only the disclosure chevron moves: 160 ms, ease-out.
  - Nothing moves under reduced motion.
  - No entrance animations.
- **Icons.** Inline SVG at one stroke weight, always next to a word or with an accessible name.
- **Theme.** Light only in the PoC: the portal is used at a desk in daylight. The tokens leave room for a dark theme later, without component changes.

## Accessibility

- **Standard.** WCAG 2.2 AA: text contrast of at least 4.5:1, and at least 3:1 for large text and control borders.
- **Keyboard.**
  - Every action works from the keyboard.
  - A visible focus ring on every control.
  - A skip link to the work area.
  - Landmarks for the header, rail and work area.
- **Words carry state.** Color never carries state alone.
- **Announcements are restrained.**
  - Announced politely: run state changes and command results, such as "Run started. Planning."
  - Never announced: individual activity lines.
- **Targets and zoom.**
  - Targets at least 24 × 24 pixels; buttons stay 34 pixels tall.
  - Layouts wrap cleanly at 200% zoom.
- **Reduced motion is respected everywhere.**

## Performance budgets

Today the portal ships 57.7 KB of gzipped JavaScript and 3.5 KB of gzipped CSS. The budgets are:

- **Initial JavaScript:** at most 80 KB gzipped for the shell, Home and the workbench.
- **Run page:** a separate chunk of at most 60 KB gzipped, loaded on demand.
- **CSS:** at most 10 KB gzipped.
- **Data:**
  - Lists page at 50 rows by default.
  - Summary reads stay under 20 KB.
  - No read returns a whole repository.
- **No background work** while the tab is hidden.

## Anti-goals

The portal has failed, even if it looks finished, if it has any of these:

- a merge button, or anything that merges on the requester's behalf;
- a notifications inbox: attention lives on Home and where the work is;
- a transcript or chat view that replaces the session log on GitHub;
- internal mechanics as UI copy: receipts, effect phases, generations;
- dashboards of tiles or hero numbers;
- the same setting controlled in two places, with two behaviors;
- a run page where the requester has to read logs to know what to do next;
- estimated costs, or an unknown shown as zero;
- more than one theme in the PoC.

## Later

These are outside the PoC, and recorded so they aren't designed in by accident:

- a dark theme;
- team views with several requesters;
- email or chat notifications;
- editing a plan directly instead of requesting changes;
- scheduled or label-triggered runs;
- runs across repositories;
- Azure DevOps;
- layouts below laptop size.

## Left to the builder

- Exact copy, icons and the chart form in Statistics.
- Polling cadence and how much activity a session line keeps.
- Whether the run page uses one column or two at 1080 pixels wide, as long as the pieces stay first.
- Component boundaries, so long as no single component carries the whole run page.
