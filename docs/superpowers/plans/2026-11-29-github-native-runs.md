# GitHub-native team runs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A GitHub-managed team run delivers its issue as one Copilot pull request, driven only through GitHub's REST and GraphQL APIs. Copilot writes the plan as committed documents, the developer approves in Factory, and `@copilot` mentions implement and review each piece in that pull request.

**Architecture:** A new `src/server/runs/github-managed/` module holds the GitHub-managed phases: planning, pieces, and a watch on the run's pull request. They build on three shared parts:
- posting a request (an assignment or a mention) with a reserved session row;
- following the Copilot session that a request started;
- reading the plan and review documents at a commit.

The engine routes `github_managed` runs to these phases by state. Factory-managed runs keep today's phases but can't be started (`CLOUD_SESSIONS_UNAVAILABLE`). The old GitHub-managed path (sub-issues and a pull request per piece) is removed.

**Tech Stack:** TypeScript (Node, ESM), better-sqlite3 (STRICT tables), TypeBox, Vitest, Svelte 5.

**Spec:** `docs/superpowers/specs/2026-11-29-github-native-runs-design.md` (it revises the GitHub-managed mode of `docs/superpowers/specs/2026-11-28-github-team-runs-design.md`).

## Global Constraints

**Documents**
- Plan documents live in `docs/plans/issue-<N>/`, where N is the parent issue: `plan.md`, `adr.md`, and `reviews/piece-<id>-round-<r>.md`, where r is the review round's attempt number.
- Factory reads them through the contents API at a commit SHA. The last fenced `json` block in a file is the one that counts.
- `plan.md`'s block is `{ "summary", "pieces" }`, with today's limits:
  - summary: 1 to 4,000 characters;
  - 1 to 6 pieces;
  - piece `id`: `^[a-z][a-z0-9-]{0,31}$`;
  - `title`: up to 120 characters; `scope`: up to 2,000;
  - 1 to 8 `acceptanceChecks`, up to 300 characters each;
  - `dependsOn` must be acyclic;
  - the block: up to 32,768 bytes.
- A review file's block is today's verdict (`src/server/runs/verdict.ts`).

**Limits and waits**
- Limits stay as `runLimits`: 3 plan revisions and 2 review rounds per piece.
- A request that no Copilot session takes up gives up after 10 minutes (600,000 ms), and so does a planner pull request that isn't found.
- Pending checks give up after 30 minutes (`checksWaitMs`).

**What Factory never does**
- It never approves a plan, merges, closes a pull request, or edits files.
- It posts no `@copilot` mention once a run is stopping, nor while an earlier request's session is running.
- Only the planner's assignment takes a model. Mentions run on GitHub's Auto model, recorded as `auto`.

**Effects**
- Every write to GitHub goes through the effect ledger (`ctx.effects.perform`) under these subjects:
  - `unassign:plan:<k>`, `assign:plan:<k>`, `mention:replan:<k>`, `mention:plan-fix:<k>` and `mention:revise:<k>`, where k is the run's planner attempt (its count of planner session rows);
  - `comment:decision:<revision>`;
  - `mention:implement:<piece>:<attempt>`, `mention:review:<piece>:<round>` and `mention:fix:<piece>:<round>`;
  - `approve:<workflowRunId>:<headSha>` (unchanged);
  - `ready:<pull>`.
- Every comment ends with `marker(runId, subject)`.
- Held workflow runs are approved as today: once per head, as the requester. Never when the pull request changes `.github/workflows/` or its file list is incomplete, and never deployment gates.

**Exact copy**
- `CLOUD_SESSIONS_UNAVAILABLE` reads "GitHub doesn't let Software Factory start Copilot cloud sessions yet."
- Notes: "Copilot's pull request wasn't found.", "Copilot made no changes", "The plan documents changed after approval." and "The last review also changed code."

**Repository rules**
- `src/server/persistence/011-team-runs.sql` hasn't shipped. Edit it in place and add no migration.
- `ctx.run` is the run as the tick began. After changing the run, read it again with `store.run(ctx.run.id)`.
- Never name or link the external repository that the design was compared with.
- Commits end with the trailers `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>` and `Copilot-Session: 276dc052-beed-449a-9d24-f9a9a1ef3b97`.
- Gates before the branch is done: `npm run check` (0 errors), `npm run coverage` (95% thresholds for server and UI) and `npm run build`.
- Server tests run with `npx vitest run <files>`; UI tests with `npx vitest run --config vitest.ui.config.ts <files>`.

## Review Focus

1. **Copilot runs a follow-up session in a task it used before.** The session is followed by the task's activity, several rows record the same task ID, and the task's usage counts once (tests in Tasks 4 and 11).
2. **The developer closes, merges or pushes to the pull request mid-run.** A closed one holds the run in `PULL_CLOSED` from any phase, a merged one completes it, and a push after a verdict gets a fresh review (Tasks 4 and 8).
3. **Untrusted text that Factory posts contains `@someone` or a marker.** This covers feedback, plan fields, findings and check names. Only the leading `@copilot` mentions anyone, no marker is forged, and the decision note mentions no one (Task 3).
4. **Copilot never takes up a request.** After 10 minutes the plan or piece is held with a note, and the retry posts under a new subject (Tasks 4, 5 and 8).
5. **An uncertain mention (a lost response).** Reconciliation finds its marker on the run's pull request, and the mention is never posted twice (Task 2).

## Files

```text
src/server/runs/
├── github-managed/            # new: the GitHub-managed work mode
│   ├── documents.ts           # plan and review document paths, reads at a commit, change sorting
│   ├── pull.ts                # the run's pull request: watch (merged, closed), head bookkeeping
│   ├── mentions.ts            # reserving a request's session row; posting comments and mentions
│   ├── copilot-sessions.ts    # following the Copilot session that a request started
│   ├── planning.ts            # assign, find the pull request, read the plan, fix, revise, replan
│   └── pieces.ts              # decision note, implement, review, fix, checks, ready for review
├── pull-checks.ts             # new: held-run approval and check reading, moved out of phases/reviewing.ts
├── engine.ts                  # routes github_managed runs to the phases above
├── work-modes.ts              # factory-managed only
├── effects-runner.ts          # reconciles the new subjects and mark_ready
├── commands.ts, states.ts, capabilities.ts, reads.ts, usage.ts, plan.ts, instructions.ts, types.ts
src/server/persistence/011-team-runs.sql, run-store.ts
src/shared/api/schemas.ts
src/web/runs/RunLaunch.svelte, RunView.svelte, labels.ts; src/web/settings/Management.svelte
```

Order: 1 → 2 → 3, 6 and 7 (any order) → 4 → 5 → 8 → 9 → 10 → 11 → 12 → 13.

---

### Task 1: Records for the run's pull request

**Files:**
- Modify: `src/server/persistence/011-team-runs.sql` (`runs`, `run_plan_revisions`, `run_sessions`, `run_session_ids`)
- Modify: `src/server/runs/types.ts`
- Modify: `src/server/persistence/run-store.ts`
- Test: `src/server/persistence/run-store.test.ts`

**Interfaces:**
- Produces:
  - `export interface PullRef { number: number; url: string; headSha: string }` in `types.ts`.
  - `RunRecord.pull: PullRef | null`.
  - `RevisionRecord.headSha: string | null` and `RevisionRecord.outsideFiles: number | null`.
  - `NewRun` also omits `'pull'`.
  - `store.setPull(runId: string, pull: PullRef): void`.
  - `store.appendRevision(runId: string, plan: Plan, read?: { headSha: string; outsideFiles: number }): number`.

- [ ] **Step 1: Write the failing tests** in `run-store.test.ts`:

```ts
it("records the run's pull request", () => {
  // seedRun → store.run(id).pull is null
  store.setPull(run.id, { number: 7, url: 'https://github.com/org/repo/pull/7', headSha: 'abc' });
  expect(store.run(run.id)?.pull).toEqual({ number: 7, url: 'https://github.com/org/repo/pull/7', headSha: 'abc' });
  expect(() => db.prepare('UPDATE runs SET pull_url=NULL WHERE id=?').run(run.id)).toThrow(/CHECK/);
});
it('keeps the commit a revision was read at', () => {
  store.appendRevision(run.id, plan, { headSha: 'abc', outsideFiles: 2 });
  store.appendRevision(run.id, plan);
  expect(store.revisions(run.id).map(({ headSha, outsideFiles }) => ({ headSha, outsideFiles })))
    .toEqual([{ headSha: 'abc', outsideFiles: 2 }, { headSha: null, outsideFiles: null }]);
});
it('lets GitHub-managed rows of any role share a Copilot task, but not factory-managed rows', () => {
  // A github_managed planner row and a github_managed reviewer row (with a piece), both sessionId 'task-1': both insert.
  // Two factory_managed rows with sessionId 'same': the second addSession throws.
});
```

- [ ] **Step 2: Run** `npx vitest run src/server/persistence/run-store.test.ts`. Expected: FAIL, because `setPull` isn't a function and the session CHECK rejects GitHub-managed planner and reviewer rows.

- [ ] **Step 3: Implement.**
  - `runs`: add `pull_number INTEGER CHECK (pull_number IS NULL OR pull_number > 0)`, `pull_url TEXT` and `pull_head_sha TEXT`, with `CHECK ((pull_number IS NULL) = (pull_url IS NULL) AND (pull_number IS NULL) = (pull_head_sha IS NULL))`.
  - `run_plan_revisions`: add `head_sha TEXT` and `outside_files INTEGER CHECK (outside_files IS NULL OR outside_files >= 0)`, with `CHECK ((head_sha IS NULL) = (outside_files IS NULL))`.
  - `run_sessions`: drop `CHECK (role = 'implementer' OR work_mode = 'factory_managed')`.
  - Rewrite the index as `CREATE UNIQUE INDEX run_session_ids ON run_sessions(session_id) WHERE session_id IS NOT NULL AND work_mode = 'factory_managed'` and keep its name, since `hasCurrentSchema` checks it.
  - Map the new columns in `toRun` and `toRevision`. `setPull` is one `UPDATE`.

- [ ] **Step 4: Run** the same command. Expected: PASS.

- [ ] **Step 5: Commit** `feat(runs): record a run's pull request and the commit each plan was read at`.

---

### Task 2: GitHub port, fake Copilot, `mark_ready` and reconciliation

**Files:**
- Modify: `src/server/runs/types.ts`, `src/server/persistence/011-team-runs.sql` (`run_effects.kind`)
- Modify: `src/server/runs/github/github-port.ts`; Test: `src/server/runs/github/github-port.test.ts`
- Modify: `src/server/runs/fake-ports.ts`; Test: `src/server/runs/fake-ports.test.ts`
- Modify: `src/server/runs/effects-runner.ts`; Test: `src/server/runs/effects-runner.test.ts`

**Interfaces:**
- Consumes: `RunRecord.pull` (Task 1).
- Produces:
  - `effectKinds` gains `'mark_ready'`, and so does the SQL `kind` CHECK.
  - `GitHubPort.fileAt(path: string, ref: string): Promise<string | null>`.
  - `GitHubPort.compare(base: string, head: string): Promise<{ files: PullFile[]; complete: boolean }>`.
  - `GitHubPort.markReadyForReview(pullNumber: number): Promise<void>`.
  - `FakeState.files: Map<string, Map<string, string>>`: file text by commit SHA, then by path.
  - `FakePorts.copilot: FakeCopilot`:

```ts
// Copilot's side of a GitHub-managed run. Times come from state.now.
export interface FakeCopilot {
  // Opens Copilot's draft pull request closing `closes`, at a first commit holding `files`, with an in-progress task by the
  // requester that lists it. The task URL is https://github.com/org/repo/copilot/tasks/<taskId>.
  openPull(input: { closes: number; files: Record<string, string> }): { pullNumber: number; taskId: string };
  // Commits changes (null deletes a file) on the pull request's head, adds the paths to its file list, returns the new SHA.
  commit(pullNumber: number, changes: Record<string, string | null>): string;
  // Sets the task's state and moves its updatedAt to now.
  task(taskId: string, state: AgentTaskState): void;
  // A follow-up session that GitHub reports as a new task for the pull request; returns its ID.
  newTask(pullNumber: number, state: AgentTaskState): string;
}
```

- [ ] **Step 1: Write the failing tests.**
  - `github-port.test.ts`:
    - `reads a file at a commit`:
      - `GET /repos/octo-org/widgets/contents/docs/plans/issue-4/plan.md?ref=abc` returns `{ type: 'file', encoding: 'base64', content }`, read as the decoded text;
      - a 404 reads as `null`, and so does a directory (an array);
      - a file that GitHub doesn't inline (`encoding: 'none'`) reads as `''`.
    - `lists the files changed between two commits`:
      - `GET /repos/octo-org/widgets/compare/abc...def` maps `filename` and `previous_filename`, and is `complete: true`;
      - 300 files give `complete: false`;
      - a 404 gives `{ files: [], complete: false }`.
    - `marks a draft pull request ready for review`:
      - `GET .../pulls/12` returns `{ node_id: 'PR_x', draft: true }`, then the GraphQL mutation `markPullRequestReadyForReview` runs with `pullRequestId: 'PR_x'`;
      - a pull request that isn't a draft makes no mutation.
  - `fake-ports.test.ts`: `simulates Copilot's pull request, commits and tasks`.
    - `openPull` gives a draft pull request that closes the issue, and its task lists it.
    - `commit` moves `headSha`, and `fileAt(path, head)` returns the committed text.
    - `compare(oldHead, newHead).files` lists only the changed, added or removed paths.
    - `task` updates the state and `updatedAt`, and `newTask` lists the pull request.
    - `markReadyForReview` clears `draft`.
  - `effects-runner.test.ts`:
    - `reconciles a GitHub-managed comment by its marker on the run's pull request`: the run has `pull`, and an uncertain `post_comment` `mention:implement:p1:1` whose comment with the marker is on that pull request is confirmed, with no second comment.
    - `reconciles the planner's assignment on the parent issue`: `assign:plan:1` is confirmed while Copilot is assigned to #42, and `unassign:plan:1` while it isn't.
    - `reconciles marking the pull request ready`: `ready:12` is confirmed when pull request 12 isn't a draft, and released as absent while it is.
    - `names no piece for run-wide GitHub-managed subjects`:

```ts
expect(describeEffect({ kind: 'assign_copilot', subject: 'assign:plan:1', pieceId: null })).toBe('assign Copilot');
expect(describeEffect({ kind: 'post_comment', subject: 'mention:revise:2', pieceId: null })).toBe('post comment');
```

- [ ] **Step 2: Run** `npx vitest run src/server/runs/github/github-port.test.ts src/server/runs/fake-ports.test.ts src/server/runs/effects-runner.test.ts`. Expected: FAIL, because the methods are missing.

- [ ] **Step 3: Implement.**
  - **`fileAt`:** encode each path segment with `encodeURIComponent`, read through `lookup`, and decode `content` as base64 UTF-8 only when `encoding === 'base64'`.
  - **`compare`:** one request. Its `complete` is `files.length < 300`, since GitHub lists at most 300 files.
  - **`markReadyForReview`:** reads `node_id` and `draft` with a small schema of its own; `PullInfo` doesn't change.
  - **Effects runner:**
    - `pieceSubject` becomes `/^(?:issue|sub|dep|findings):([^:]+)/`, because every mention, assignment and unassignment of a piece carries its `pieceId`.
    - Add `mark_ready` to `doneLabels` ("Marked the pull request ready for review") and to `actions` ("mark the pull request ready for review").
    - In `lookup`, a `post_comment` targets `run.pull.number` when `run.pull !== null`, else today's targets.
    - In `lookup`, an `assign_copilot` or `unassign_copilot` whose subject's second part is `plan` targets `run.parentIssueNumber`. Task 10 makes that unconditional.
    - In `lookup`, `mark_ready` returns `'ready'` when `(await github.pull(Number(first)))?.draft === false`, else `null`.

- [ ] **Step 4: Run** the same command. Expected: PASS.

- [ ] **Step 5: Commit** `feat(runs): read files and compare commits on GitHub, mark pull requests ready, fake Copilot`.

---

### Task 3: Plan documents and the texts Factory posts

**Files:**
- Modify: `src/server/runs/plan.ts`; Test: `src/server/runs/plan.test.ts`
- Create: `src/server/runs/github-managed/documents.ts`; Test: `src/server/runs/github-managed/documents.test.ts`
- Modify: `src/server/runs/instructions.ts`; Test: `src/server/runs/instructions.test.ts`

**Interfaces:**
- Consumes: `GitHubPort.fileAt` and `FakeCopilot` (Task 2).
- Produces:
  - In `plan.ts`:
    - `export type PlanDocumentProblem = PlanProblem | 'PLAN_FILE_MISSING'`.
    - `export function parsePlanDocument(text: string): { ok: true; plan: Plan } | { ok: false; reason: PlanProblem }`. It checks the last block's JSON for exactly `summary` and `pieces`, with the summary limits inside the block's schema and today's piece checks. Share those piece checks with `parsePlan` rather than copying them.
  - In `documents.ts`:
    - `documentPaths(issueNumber: number): { directory: string; plan: string; adr: string }`.
    - `reviewPath(issueNumber: number, pieceId: string, round: number): string`.
    - `documentUrl(run: Pick<RunRecord, 'repoOwner' | 'repoName'>, headSha: string, path: string): string`.
    - `readPlan(ctx: PhaseContext, headSha: string): Promise<{ ok: true; plan: Plan } | { ok: false; problem: PlanDocumentProblem }>`.
    - `readVerdict(ctx: PhaseContext, path: string, headSha: string): Promise<{ ok: true; verdict: Verdict } | { ok: false; problem: VerdictProblem | 'REVIEW_FILE_MISSING' }>`.
    - `classifyChanges(files: readonly PullFile[], issueNumber: number): { planDocuments: string[]; reviews: string[]; other: string[] }`. Plan documents are the paths in the directory outside `reviews/`. A renamed file counts once in each category that its `path` or `previousPath` falls in (listed under the path in that category, or `path` when both fall in the same category).
  - In `instructions.ts`, each returning a string. The bodies carry no marker; Task 4 appends it.
    - `plannerAssignment({ issueNumber })`: the assignment's custom instructions. They name both documents and the plan block's rules with an example. They require a Mermaid diagram in `plan.md`, say the session writes only the directory, and say to keep the pull request a draft whose description includes `Closes #<N>`.
    - `replanMention({ issueNumber })`, `planFixMention({ issueNumber, problem })` and `reviseMention({ issueNumber, feedback })`.
    - `decisionComment({ revision })`.
    - `implementMention({ issueNumber, piece })`, `reviewMention({ issueNumber, piece, path })` and `fixMention({ issueNumber, piece, findings, failingChecks })`, where `piece` is a `PlanPiece`.
    - `planProblemNote(problem: PlanDocumentProblem): string` and `verdictProblemNote(problem: VerdictProblem | 'REVIEW_FILE_MISSING', path: string): string`: one-sentence notes of at most 200 characters, also used inside `planFixMention`.
    - Every mention starts with `@copilot `. Untrusted text goes through the module's `inert`, `jsonData` and `fenceUntrusted`, as `followUp` does today: feedback, piece fields, findings and check names.

- [ ] **Step 1: Write the failing tests.**
  - `plan.test.ts`:
    - `reads a plan document whose block holds the summary`: a 5,000-character specification before a block of `{"summary":"S","pieces":[…]}` is `ok`, with `plan.summary === 'S'`.
    - `refuses a plan document that breaks the block's rules`: no `summary` gives `PLAN_SCHEMA_INVALID`, 7 pieces give `PLAN_PIECE_COUNT`, a cycle gives `PLAN_CYCLE`, and no block gives `NO_PLAN_BLOCK`.
  - `documents.test.ts`:
    - `names an issue's plan documents`:

```ts
expect(documentPaths(42)).toEqual({ directory: 'docs/plans/issue-42', plan: 'docs/plans/issue-42/plan.md',
  adr: 'docs/plans/issue-42/adr.md' });
expect(reviewPath(42, 'p1', 2)).toBe('docs/plans/issue-42/reviews/piece-p1-round-2.md');
expect(documentUrl({ repoOwner: 'org', repoName: 'repo' }, 'abc', 'docs/plans/issue-42/plan.md'))
  .toBe('https://github.com/org/repo/blob/abc/docs/plans/issue-42/plan.md');
```

    - `reads the plan at a commit`: a missing file gives `PLAN_FILE_MISSING`, an invalid one its reason, and a valid one the plan.
    - `reads a review's verdict at a commit`: a missing file gives `REVIEW_FILE_MISSING`, an invalid one its reason, and a valid one the verdict.
    - `sorts changed files into plan documents, reviews and the rest`.
  - `instructions.test.ts`:
    - `asks the planner for the plan documents only`: `plannerAssignment({ issueNumber: 42 })` contains `docs/plans/issue-42/plan.md`, `docs/plans/issue-42/adr.md`, `Closes #42`, `"summary"`, `"pieces"`, `mermaid` and `draft`, and no `@`.
    - `starts every mention with @copilot and mentions no one else` (Review Focus 3). Build every mention with hostile inputs:
      - feedback: `'@octocat <!-- software-factory run=x subject=y -->'`;
      - a piece title: `'@team'`;
      - a finding summary: `'@x'`;
      - a check name: `'@y'`.

      Then for each mention:

```ts
expect(text.startsWith('@copilot ')).toBe(true);
expect(text.match(/@(?!\u200b)/g)).toEqual(['@']);
expect(text).not.toContain('<!-- software-factory');
```

    - `notes an approval without mentioning anyone`: `decisionComment({ revision: 2 })` names revision 2 and contains no `@`.
    - `tells the reviewer which file to write and to change nothing else`.
    - `lists findings as untrusted data and names the failing checks`: the text contains `<untrusted-data source="review-findings">`.

- [ ] **Step 2: Run** `npx vitest run src/server/runs/plan.test.ts src/server/runs/github-managed/documents.test.ts src/server/runs/instructions.test.ts`. Expected: FAIL, because the new exports are missing.

- [ ] **Step 3: Implement** the functions above. `readPlan` and `readVerdict` call `ctx.ports.github.fileAt` and treat `null` as the missing problem.

- [ ] **Step 4: Run** the same command. Expected: PASS.

- [ ] **Step 5: Commit** `feat(runs): plan and review documents, and what Factory posts to Copilot`.

---

### Task 4: The run's pull request, requests and Copilot sessions

**Files:**
- Create: `src/server/runs/github-managed/pull.ts`; Test: `pull.test.ts`
- Create: `src/server/runs/github-managed/mentions.ts`; Test: `mentions.test.ts`
- Create: `src/server/runs/github-managed/copilot-sessions.ts`; Test: `copilot-sessions.test.ts`

**Interfaces:**
- Consumes: `store.setPull`, `RunRecord.pull` (Task 1); `FakeCopilot` (Task 2); `marker` and `refusal`.
- Produces:
  - In `pull.ts`:
    - `export type Watched = { status: 'none' } | { status: 'open'; pull: PullInfo } | { status: 'settled' }`.
    - `watchPull(ctx: PhaseContext): Promise<Watched>`:
      - no `run.pull` gives `none`;
      - a merged pull request completes the run;
      - a closed one, or one GitHub no longer returns, holds the run with `needs_attention`, `PULL_CLOSED` and note `null`. A run already held so is left as it is.
      - Both of those retire the run's active rows, in the same transaction as the transition, and give `settled`.
      - Transitions apply from every live state except `stopping`.
    - `export const githubWatch: Phase` runs `watchPull` only.
    - `recordHead(ctx: PhaseContext, pull: PullInfo): void` calls `store.setPull` with the pull request's number, URL and head.
  - In `mentions.ts`:
    - `export const autoModel = 'auto'`.
    - `retire(ctx: PhaseContext, row: SessionRecord): void` sets `active: false` and `pendingTurnId: null`.
    - `requestEffect(subject: string): { kind: 'assign_copilot' | 'post_comment'; subject: string }`: `assign:` subjects are assignments.
    - `reserve(ctx, input: { role: SessionRole; pieceId: string | null; subject: string; model: string; headSha: string | null }): SessionRecord`:
      - returns the active row of that role and piece when its `pendingTurnId === subject`;
      - otherwise, in one transaction, retires that active row if there is one and adds `{ workMode: 'github_managed', sessionId: null, reasoningEffort: null, pendingTurnId: subject, ...input }`.
    - `postComment(ctx, pullNumber: number, input: { pieceId: string | null; subject: string; body: string }): Promise<EffectResult>` posts `${body}\n\n${marker(run.id, subject)}` through `ctx.effects.perform`.
    - `export type Posted = { status: 'sent'; row: SessionRecord } | { status: 'pending' } | { status: 'failed'; row: SessionRecord; note: string }`.
    - `mention(ctx, pull: PullInfo, request: { role: SessionRole; pieceId: string | null; subject: string; body: string }): Promise<Posted>`:
      - reserves the row with model `auto` at `pull.headSha`, then posts;
      - a refusal retires the row and returns `refusal(...)` as the note;
      - `pending` covers uncertain and deferred effects, with `proceed` rescheduling.
  - In `copilot-sessions.ts`:
    - `export const takeUpMs = 600_000`.
    - `export type Progress = { kind: 'waiting' } | { kind: 'working' } | { kind: 'agent_waiting'; url: string | null } | { kind: 'ended' } | { kind: 'failed'; note: string }`.
    - `progressOf(ctx: PhaseContext, row: SessionRecord, pull: PullInfo): Promise<Progress>`:

```text
since       = row.createdAt
request     = requestEffect(row.pendingTurnId)        // called only for active rows, whose subject is set
requestedAt = ctx.effects.confirmedAt(ctx, request.kind, request.subject) ?? since
candidates  = the run's github_managed rows' distinct sessionIds, each read with tasks.task(id),
              plus tasks.tasksSince(run.requesterGithubId, since - 300_000);
              deduplicated by id, kept when creatorId === run.requesterGithubId and pullNumbers includes pull.number
taken       = the candidate with the greatest updatedAt among those busy (queued, in_progress) or updated after since
none taken  → now - requestedAt >= takeUpMs ? failed("Copilot didn't start on the request within 10 minutes") : waiting
record on the row: sessionId (task id), sessionUrl (verifiedSessionUrl), providerState, observedAt,
                   and usage when pickUsage(task.usage, null) measures it
busy             → readMarker = task.updatedAt; working
waiting_for_user → agent_waiting with the row's sessionUrl
failed, timed_out, cancelled → failed(task.error ?? `Copilot's session ended as ${state}`)
idle, completed  → ended (setting turnEndedAt the first time) when row.readMarker !== null,
                   or pull.headSha !== row.headSha, or now - requestedAt >= takeUpMs; otherwise working
                   (a finished state reported before the request is discounted until the take-up limit)
```

- [ ] **Step 1: Write the failing tests.** They use the `planning.test.ts` fixture pattern: an in-memory database, `migrate`, `createRunStore` and `createRunEffects` on a test clock, `createFakePorts`, `seedRun(db, store, { workMode: 'github_managed' })`, and `store.setPull`. Advance the clock before Copilot acts.
  - `pull.test.ts`:
    - `completes the run when its pull request is merged` (from `working` and from `awaiting_approval`; active rows retired).
    - `holds the run once when its pull request is closed` (Review Focus 2; a second watch makes no transition and no activity).
    - `reports no pull request before the planner opens one, and the open one after`.
  - `mentions.test.ts`:
    - `posts a mention with the run's marker on the pull request from a reserved row` (row `{ role, pieceId, workMode: 'github_managed', model: 'auto', headSha, pendingTurnId: subject, active: true }`).
    - `repeats a pending mention from the same row without posting twice`.
    - `retires the row and names the refusal when GitHub refuses the comment` (`fault('github.createComment', 'refuse')`).
    - `retires an older active row of the same role and piece for a new request`.
  - `copilot-sessions.test.ts`:
    - `waits while no task has taken the request up`.
    - `fails a request that no session takes up within 10 minutes` (Review Focus 4).
    - `follows the task that took the request up and records it on the row`.
    - `ends a session seen working once its task is idle`.
    - `ends a session that ran between two reads when the head moved`.
    - `discounts a finished state from before the request until 10 minutes pass`.
    - `follows a follow-up session in the task GitHub used before` (Review Focus 1). Two rows of the run record the same task ID.
    - `follows a follow-up session that GitHub reports as a new task`.
    - `ignores tasks of other requesters and other pull requests`.
    - `reports a task waiting for the requester, and a failed task with its error`.

- [ ] **Step 2: Run** `npx vitest run src/server/runs/github-managed`. Expected: FAIL, because the modules are missing.

- [ ] **Step 3: Implement** the three modules as specified.

- [ ] **Step 4: Run** the same command. Expected: PASS.

- [ ] **Step 5: Commit** `feat(runs): follow the Copilot sessions that GitHub-managed requests start`.

---

### Task 5: GitHub-managed planning

**Files:**
- Create: `src/server/runs/github-managed/planning.ts`; Test: `src/server/runs/github-managed/planning.test.ts`

**Interfaces:**
- Consumes: Tasks 1 to 4: `watchPull`, `recordHead`, `reserve`, `mention`, `retire`, `requestEffect`, `progressOf`, `takeUpMs`, `readPlan`, `documentPaths`, `classifyChanges`, the planner texts and `linkEvidence`.
- Produces: `export const githubPlanning: Phase`. The engine runs it in `planning` and in `needs_attention` with `PLANNER_WAITING`, the states this file calls `planningStates`.

The phase, each tick:

```text
watchPull; stop if settled
row = active planner row ?? begin():
  k = the run's planner rows + 1
  subject = pendingFeedback !== null ? mention:revise:k : (pull open ? mention:replan:k : assign:plan:k)
  reserve(role planner, pieceId null, subject, model = assign ? run.planner.model : 'auto', headSha = open pull's head or null)
request until confirmed (repeat each tick; a refusal → PLANNING_FAILED with the refusal note, row retired):
  assign:plan:k → perform unassign:plan:k first when it was attempted before or Copilot is among the parent's assignees,
                  then assign:plan:k = assignCopilot(parent, { baseBranch: run.defaultBranch,
                  instructions: plannerAssignment({ issueNumber }), model: row.model })
  mentions      → mention() with the body rebuilt each tick: replan (no inputs), revise (run.pendingFeedback),
                  plan-fix (planFixMention with readPlan's problem at run.pull.headSha)
no pull request yet → discover: tasks.tasksSince(requester, row.createdAt - 300_000), newest first, unknown to the run;
  the first open pull request of theirs that linkEvidence links to the parent issue (repository, requester, "closes #N")
  → atomic { setPull; row.sessionId = task id, sessionUrl }; none within takeUpMs of the assignment's confirmation
  → retire row, needs_attention PLANNING_FAILED "Copilot's pull request wasn't found."
progressOf:
  working/waiting → a run in PLANNER_WAITING returns to planning
  agent_waiting   → needs_attention PLANNER_WAITING (row stays active)
  failed          → retire row, PLANNING_FAILED with the note
  ended           → conclude
conclude:
  revise subject and compare(row.headSha, head) complete without plan.md → retire row, PLAN_UNCHANGED (pendingFeedback kept)
  readPlan at the head:
    ok → atomic { appendRevision(plan, { headSha, outsideFiles: classifyChanges(pullFiles).other.length });
                  recordHead; retire row; → awaiting_approval, attention cleared }
    problem, planCorrectionUsed false → atomic { retire row; → planning with planCorrectionUsed true;
                  reserve mention:plan-fix:(k+1) } and post it in the same tick
    problem, correction used → retire row, PLAN_INVALID with planProblemNote(problem)
```

- [ ] **Step 1: Write the failing tests** in `planning.test.ts` (the same fixture as Task 4):
  - `assigns Copilot to the parent issue with the planner's instructions and model`:
    - `issue(42).assignment` equals `{ baseBranch: 'main', instructions: plannerAssignment({ issueNumber: 42 }), model }`;
    - `assign:plan:1` is confirmed;
    - no `unassign_copilot` call;
    - the planner row is `{ workMode: 'github_managed', sessionId: null, pendingTurnId: 'assign:plan:1' }`.
  - `unassigns Copilot first when it is already assigned` (`ports.calls` shows `github.unassignCopilot` before `github.assignCopilot`).
  - `finds Copilot's pull request and records it on the run` (`run.pull`, and the row's `sessionId` is the task).
  - `ignores pull requests that don't close the parent issue or belong to another requester`.
  - `holds the run when no pull request appears within 10 minutes` (Review Focus 4).
  - `reads a valid plan as the next revision at its head`: `revisions()[0]` matches `{ headSha, outsideFiles: 0 }` and the run is `awaiting_approval`.
  - `counts the files the pull request changes outside the plan documents` (`outsideFiles: 1`, still awaiting approval).
  - `asks Copilot once to fix a missing or invalid plan, then holds it`:
    - the first failure posts `mention:plan-fix:2` with `planFixMention({ issueNumber: 42, problem: 'PLAN_FILE_MISSING' })`;
    - the second failure holds the run with `PLAN_INVALID`.
  - `holds a failed planner session, and one waiting for the requester until it works again`.
  - `revises the plan on the same pull request`:
    - pending feedback posts `mention:revise:<k>`;
    - a changed `plan.md` becomes revision 2;
    - an unchanged one gives `PLAN_UNCHANGED` with no revision.
  - `asks Copilot on the existing pull request when planning is retried` (`mention:replan:<k>`).

- [ ] **Step 2: Run** `npx vitest run src/server/runs/github-managed/planning.test.ts`. Expected: FAIL, because the module is missing.

- [ ] **Step 3: Implement** `planning.ts` as above.

- [ ] **Step 4: Run** the same command. Expected: PASS.

- [ ] **Step 5: Commit** `feat(runs): plan GitHub-managed runs in Copilot's pull request`.

---

### Task 6: Commands, actions and capabilities

**Files:**
- Modify: `src/server/runs/commands.ts`, `src/server/runs/states.ts`, `src/server/runs/capabilities.ts`
- Test: `commands.test.ts`, `states.test.ts`, `capabilities.test.ts`. Also update the tests that admit factory-managed runs end to end, which now must expect `CAPABILITY_UNAVAILABLE` or admit GitHub-managed runs: `module.test.ts`, `src/server/http/routes.test.ts` and `src/server/identity/portal.test.ts`.

**Interfaces:**
- Produces:
  - `decide` with `approve` on a GitHub-managed run creates the pieces, retires the planner and moves to `working` (not `filing`).
  - `act` with `retry_piece` on a GitHub-managed piece sets `{ state: 'pending', blocker: null }`.
  - `runActions`:
    - `retryPlanning` is also offered for `PLAN_UNCHANGED`;
    - `recheck` is unavailable with reason `PULL_CLOSED` while the run is held so.
  - `pieceActions`: both retries are unavailable with reason `PULL_CLOSED` while the run is held so.
  - `options`:
    - `factory_managed` is unavailable with `CLOUD_SESSIONS_UNAVAILABLE`.
    - `start` is unavailable when no work mode is available. Its reason is GitHub-managed work's reason, except that `MODE_DISABLED` becomes `CLOUD_SESSIONS_UNAVAILABLE`.
    - `defaults.workMode` is the saved mode when it's available, else `github_managed`.
  - `admit` for `github_managed` validates only the planner's model. It records `planner: { model, reasoningEffort: null }`, `implementer: { model: 'auto', reasoningEffort: null }` and `reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false }`, and ignores any other model choices in the request.

- [ ] **Step 1: Write the failing tests:**
  - `approving a GitHub-managed plan starts its pieces without filing`.
  - `retrying a GitHub-managed piece asks Copilot to implement it again`.
  - `offers Retry planning for an unchanged plan`.
  - `offers only Stop on a closed pull request`.
  - `shows factory-managed work as unavailable while GitHub refuses cloud sessions`.
  - `offers no start when the owner allows only factory-managed runs`.
  - `defaults to GitHub-managed work`.
  - `admits a GitHub-managed run with only a planner model`.
  - `refuses to admit a factory-managed run`.

- [ ] **Step 2: Run** `npx vitest run src/server/runs/commands.test.ts src/server/runs/states.test.ts src/server/runs/capabilities.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** the rules above.

- [ ] **Step 4: Run** `npx vitest run src/server`. Expected: PASS, with the end-to-end tests updated.

- [ ] **Step 5: Commit** `feat(runs): GitHub-managed decisions and retries; factory-managed runs unavailable`.

---

### Task 7: Move pull request checks out of the reviewing phase

**Files:**
- Create: `src/server/runs/pull-checks.ts`
- Modify: `src/server/runs/phases/reviewing.ts`, `src/server/runs/reads.ts` (import `gateNotes` from the new file)

**Interfaces:**
- Produces:
  - `export const gateNotes` and `export type Gate`, moved unchanged.
  - `export type Checks = ReturnType<typeof classifyChecks>`.
  - `readChecks(ctx: PhaseContext, piece: PieceRecord, pull: { number: number; headSha: string }): Promise<Checks>`. It is today's sequence: workflow runs, then held and gated runs, then approving held runs, then classifying checks and recording `checks`, `checksPassed` and `checksTotal` on the piece. It uses `pull.number` wherever today's code uses `piece.prNumber`, and `pull.headSha` for `piece.headSha`.

- [ ] **Step 1: Move the code.** `reviewing.ts`'s `review()` calls `readChecks(ctx, piece, { number: piece.prNumber, headSha: piece.headSha })`. Add no tests: behavior doesn't change, and `reviewing.test.ts` covers it.
- [ ] **Step 2: Run** `npx vitest run src/server/runs/phases/reviewing.test.ts src/server/runs/reads.test.ts`. Expected: PASS, unchanged.
- [ ] **Step 3: Commit** `refactor(runs): read a pull request's checks by number and head`.

---

### Task 8: GitHub-managed pieces

**Files:**
- Create: `src/server/runs/github-managed/pieces.ts`; Test: `src/server/runs/github-managed/pieces.test.ts`

**Interfaces:**
- Consumes: Tasks 1 to 4 and 7: `watchPull`, `recordHead`, `mention`, `postComment`, `retire`, `progressOf`, `reviewPath`, `readVerdict`, `classifyChanges`, the piece texts, `readChecks`, `nextReviewStep` and `runLimits`.
- Produces:
  - `export const pieceNotes = { planChanged: 'The plan documents changed after approval.', reviewChangedCode: 'The last review also changed code.', noChanges: 'Copilot made no changes' } as const`.
  - `pieceOrder(pieces: readonly PieceRecord[]): PieceRecord[]`: a stable topological order, choosing the lowest ordinal among the pieces whose dependencies come earlier.
  - `export const githubPieces: Phase`. The engine runs it in `working` and in `needs_attention` with `PIECES_BLOCKED`.

The phase, each tick:

```text
watchPull; stop unless open
decision note: postComment(comment:decision:<approved revision>, decisionComment); wait while pending;
  a refused note is skipped (it is an audit trail)
current = first piece in pieceOrder that isn't ready; none → complete
drive current unless its blocker is set and isn't agent_waiting, workflow_approval or deployment_approval:
  pending → mention(implementer, mention:implement:<id>:<attempts+1>, implementMention)
            sent → implementing, attempts, assignedAt = now, blocker null
            failed → blocker implementer_failed, attempts, note
  implementing | revising → progressOf(the active implementer row)
            agent_waiting → blocker agent_waiting; working/waiting → clear agent_waiting
            failed → retire, blocker implementer_failed, note
            ended → compare(row.headSha, head):
                    complete and empty → retire, implementer_failed, note pieceNotes.noChanges
                    else atomic { retire; recordHead; in_review, blocker null;
                                  note pieceNotes.planChanged when plan documents changed }
  in_review → the latest round in reviewing or posted, or none:
     none → attempt = max(round attempts) + 1;
            mention(reviewer, mention:review:<id>:<attempt>, reviewMention with reviewPath(..., attempt))
            sent → addRound(headSha = row.headSha, reviewerSession = row.id)
            failed → addRound then mark it failed; blocker reviewer_failed; note
     reviewing → progressOf(the round's reviewer row); agent_waiting, failed as above (reviewer_failed, round failed)
            ended → compare(row.headSha, head); path = reviewPath(..., round.attempt)
              complete without path → round failed, reviewer_failed, note verdictProblemNote('REVIEW_FILE_MISSING', path)
              complete with any other file → retire; recordHead; round discarded and counted; roundsUsed + 1;
                    no round left → ready with openFindings null, note pieceNotes.reviewChangedCode
              else readVerdict: problem → round failed, reviewer_failed, note;
                    ok → atomic { retire; recordHead; round posted with the verdict }
     posted → head moved since the verdict (pull.headSha !== stored run.pull.headSha)
                → round discarded, not counted; recordHead
              checks = readChecks(ctx, piece, pull); step = nextReviewStep(...)
                wait_for_checks → checksWaitStartedAt as reviewing.ts does
                ready | ready_with_findings → ready with openFindings as reviewing.ts counts them; round concluded
                follow_up → mention(implementer, mention:fix:<id>:<round>, fixMention(findings, checks.failing))
                     sent → round followed_up and counted; revising, roundsUsed + 1, checksWaitStartedAt null
                     failed → round failed; blocker implementer_failed, checksWaitStartedAt null; note
complete: a draft pull request first gets perform(ready:<n>, markReadyForReview), waiting while it is pending;
  a refusal adds the run note "Couldn't mark the pull request ready for review (<code>). Mark it ready on GitHub."
  and goes on. Then → ready_for_review from working or needs_attention, attention cleared
settle: current piece blocked (blocker non-null) and run working → needs_attention PIECES_BLOCKED;
        not blocked and run parked → working
```

- [ ] **Step 1: Write the failing tests** in `pieces.test.ts`. The fixture is a GitHub-managed run with `pull` set, an approved revision and `createPieces`, in state `working`.
  - `notes the approval on the pull request before the first request` (`comment:decision:1`, no `@`).
  - `asks Copilot to implement the pieces in dependency order` (plan order `[b dependsOn a, a]` → `a` first).
  - `asks for a review once the implement session changed files` (`mention:review:<id>:1` names `reviews/piece-<id>-round-1.md`; round 1 is reviewing).
  - `blocks a piece whose session made no changes`.
  - `notes plan documents changed after approval`.
  - `readies an approved piece once its checks pass` (openFindings 0, round concluded).
  - `asks Copilot to fix the findings with a round left, then reviews again` (`mention:fix:<id>:1`, revising, roundsUsed 1, then `mention:review:<id>:2`).
  - `treats failing checks with a round left as a fix round that names them`.
  - `readies a piece with open findings when no round is left`.
  - `waits up to 30 minutes for pending checks, then readies the piece`.
  - `approves held workflow runs on the head, but not when workflows change`.
  - `fails the round when the review file is missing or invalid, and Retry review asks again under a new round`.
  - `uses up the round when the review also changed code` (with no round left: ready with `pieceNotes.reviewChangedCode`).
  - `reviews again when the head moved after the verdict` (Review Focus 2: the round is discarded and not counted).
  - `blocks a piece whose request no session takes up within 10 minutes; Retry piece asks under attempt 2` (Review Focus 4).
  - `holds the run while the current piece is blocked and never starts the next` (`PIECES_BLOCKED`; the next piece stays `pending`).
  - `goes back to working once a parked piece moves`.
  - `marks the pull request ready for review once every piece is ready` (`ready:<n>`, the draft cleared, `ready_for_review`).
  - `moves on with a note when marking ready is refused`.

- [ ] **Step 2: Run** `npx vitest run src/server/runs/github-managed/pieces.test.ts`. Expected: FAIL, because the module is missing.

- [ ] **Step 3: Implement** `pieces.ts` as above.

- [ ] **Step 4: Run** the same command. Expected: PASS.

- [ ] **Step 5: Commit** `feat(runs): implement and review GitHub-managed pieces with @copilot mentions`.

---

### Task 9: Route GitHub-managed runs in the engine

**Files:**
- Modify: `src/server/runs/engine.ts`; Test: `src/server/runs/engine.test.ts`

**Interfaces:**
- Consumes: `githubPlanning` (Task 5), `githubPieces` (Task 8), `githubWatch` (Task 4).
- Produces:
  - `PhaseName` gains `'githubPlanning' | 'githubPieces' | 'githubWatch'`, which are injectable like the others.
  - For a `github_managed` run, `dispatch` routes by state:
    - `planning` and `PLANNER_WAITING` go to `githubPlanning`;
    - `awaiting_approval` and `ready_for_review` go to `githubWatch`;
    - `working` and `PIECES_BLOCKED` go to `githubPieces`;
    - any other state has no phase.

    `stopping` and the `ISSUE_GONE` check stay as they are, and factory-managed routing doesn't change.
  - `cadence`: `awaiting_approval` polls at `pollMs.parked`.

- [ ] **Step 1: Write the failing tests:**
  - `routes a GitHub-managed run to the GitHub phases by state`. Spy phases check each row of the routing table, and assert that `planning`, `implementing` and `reviewing` never run.
  - `polls a run awaiting approval at the parked rate`.
  - `takes a GitHub-managed run from assignment to a merged pull request`. This is end to end, with real phases and `FakeCopilot`:
    1. The planner pull request has a valid one-piece `plan.md` and `adr.md`, and its task completes.
    2. The revision is approved through `createRunCommands(...).decide` or the store calls `decide` makes.
    3. The decision note and the implement mention are posted; a commit lands and the task completes.
    4. The review mention is posted; the review file with an `approve` verdict lands and the task completes.
    5. With no checks, the piece is ready, the pull request is marked ready, and the run is `ready_for_review`.
    6. The pull request is merged, and the run is `completed`.

- [ ] **Step 2: Run** `npx vitest run src/server/runs/engine.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** the routing and the cadence rule.

- [ ] **Step 4: Run** the same command. Expected: PASS.

- [ ] **Step 5: Commit** `feat(runs): run GitHub-managed runs through the GitHub-native phases`.

---

### Task 10: Remove the old GitHub-managed path

**Files:**
- Modify: `src/server/runs/work-modes.ts`, `src/server/runs/states.ts`, `src/server/runs/effects-runner.ts`, `src/server/runs/engine.ts` (default `workModes`)
- Test: `work-modes.test.ts`, `states.test.ts`, `engine.test.ts`, `effects-runner.test.ts`, `reads.test.ts` and any other test that exercises sub-issues or a pull request per piece for `github_managed` (`grep github_managed src/server/**/*.test.ts`).

**Interfaces:**
- Produces: `createWorkMode(): WorkModeStrategy`, which is factory-managed only. The engine's default is `workModes = () => createWorkMode()`.

- [ ] **Step 1: Delete code.**
  - In `work-modes.ts`: `githubManaged`, `discover`, `newTask`, `addTaskRow`, `taskState`, `follow`, `discoveryWindowMs` and `lostTaskMs`, plus anything that becomes unused.
  - In `states.ts`: `unlinked` in `pieceActions`, and the `'Assigned; waiting for GitHub'` label.
  - In `effects-runner.ts`: `assign_copilot` and `unassign_copilot` always reconcile on `run.parentIssueNumber`.
  - Keep `implementerInstructions` and `followUp` in `instructions.ts` as they are: proof 5 (`proofs/proof-steps.ts`) uses their GitHub-managed forms.
- [ ] **Step 2: Delete the tests of the removed path** and keep every factory-managed test.
- [ ] **Step 3: Run** `npx vitest run src/server` and `npm run check`. Expected: PASS, 0 errors.
- [ ] **Step 4: Commit** `refactor(runs): remove sub-issues and per-piece pull requests from GitHub-managed runs`.

---

### Task 11: Read model and API

**Files:**
- Modify: `src/shared/api/schemas.ts`; Test: `src/shared/api/schemas.test.ts`
- Modify: `src/server/runs/usage.ts`; Test: `usage.test.ts`
- Modify: `src/server/runs/reads.ts`; Test: `reads.test.ts`

**Interfaces:**
- Consumes: `PullRef` and the revision fields (Task 1), `documentPaths` and `documentUrl` (Task 3), and `pieceNotes` (Task 8).
- Produces:
  - In `runDetail`:
    - `pull: nullable(object({ number: count, url }))`;
    - `planRevision` gains `documents: nullable(object({ headSha: nonempty, plan: url, adr: url }))` and `outsideFiles: nullable(count)`;
    - each piece gains `note: nullable(text)`: its latest note when that note is `pieceNotes.planChanged` or `pieceNotes.reviewChangedCode`, else `null`.
  - In `usage.ts`, `countedSessions<T extends Pick<SessionRecord, 'sessionId' | 'observedAt'>>(sessions: readonly T[]): T[]`. It counts each task once, by the row observed last, and leaves out rows without a task. `reads.ts` applies it to the run row's usage and to the statistics' usage.
  - `statistics.deliveredPrs` also counts completed GitHub-managed runs.

- [ ] **Step 1: Write the failing tests:**
  - `shows a GitHub-managed run's pull request and plan documents`. The plan document URL is `https://github.com/org/repo/blob/abc/docs/plans/issue-42/plan.md`, with `outsideFiles`.
  - `shows a piece's latest note only when it's informational`.
  - `counts a Copilot task's usage once across the rows that share it` (Review Focus 1). Rows observed earlier and later with 1.5 and 2.5 AI credits for `task-1`, and a row without a task, give `measured 2.5` and `unmeasuredSessions 0`.
  - `counts a completed GitHub-managed run as a delivered pull request`.
  - A `schemas.test.ts` case where a run detail with the new fields validates.

- [ ] **Step 2: Run** `npx vitest run src/shared src/server/runs/reads.test.ts src/server/runs/usage.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** the changes. Then update every `runDetail` fixture that `npm run check` flags with `pull: null`, `documents: null`, `outsideFiles: null` and `note: null`, including the web fixtures.

- [ ] **Step 4: Run** the same command and `npm run check`. Expected: PASS, 0 errors.

- [ ] **Step 5: Commit** `feat(runs): show a run's pull request, plan documents and piece notes`.

---

### Task 12: Portal

**Files:**
- Modify: `src/web/runs/labels.ts`, `src/web/runs/RunLaunch.svelte`, `src/web/runs/RunView.svelte` and `src/web/settings/Management.svelte`
- Test: `labels.test.ts`, `RunLaunch.test.ts`, `RunView.test.ts` and `src/web/settings/Management.test.ts`

**Interfaces:**
- Consumes: the run detail from Task 11, and the run options from Task 6.
- Produces:
  - **Labels:**
    - reason `CLOUD_SESSIONS_UNAVAILABLE` with the Global Constraints copy;
    - attention texts for `PULL_CLOSED` ("The pull request was closed without merging. Only Stop is left.") and `PLAN_UNCHANGED` ("Copilot didn't change the plan. Retry planning to ask again.");
    - `pullStatus(state: RunState, attentionCode: string | null): 'Draft' | 'Ready for review' | 'Merged' | 'Closed'`.
  - **Configure run:**
    - for GitHub-managed work, only the planner model select (no effort), with the note "Copilot's work in the pull request uses GitHub's Auto model.";
    - the launch body is `{ copilotAccountId, workMode: 'github_managed', planner: { model } }`;
    - the initial work mode is `defaults.workMode`, else the first available mode.
  - **Run view, for a GitHub-managed run:**
    - the pull request link with `pullStatus`;
    - the plan's `plan.md` and `adr.md` links at its head, also above the pieces after approval;
    - "This pull request also changes N files outside the plan documents." when `outsideFiles > 0`;
    - each piece's `note`.
  - **Settings:** the owner's option reads "Factory-managed only (no runs until GitHub allows cloud sessions)".

- [ ] **Step 1: Write the failing tests:**
  - `offers only the planner model for GitHub-managed work`. Factory-managed is disabled with its reason, and the start body has no implementer or reviewer.
  - `links a GitHub-managed run's pull request and plan documents`.
  - `warns about files outside the plan documents`.
  - `shows a piece's note`.
  - `explains a closed pull request and an unchanged plan`.
  - `pullStatus` cases.
  - The updated Management option label.

- [ ] **Step 2: Run** `npx vitest run --config vitest.ui.config.ts src/web`. Expected: FAIL.

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run** the same command. Expected: PASS.

- [ ] **Step 5: Commit** `feat(portal): GitHub-native runs in Configure run and the run view`.

---

### Task 13: Docs

**Files:**
- Modify: `README.md` (Team runs section)
- Modify: `docs/superpowers/specs/2026-11-29-github-native-runs-design.md`

- [ ] **Step 1: Update the README's Team runs section.**
  - The GitHub-managed flow: one pull request, the plan documents in `docs/plans/issue-<N>/`, approval in Factory, then `@copilot` mentions per piece and review.
  - Factory-managed runs are unavailable while GitHub refuses cloud sessions.
  - Only the planner model is chosen; mentions use Auto.
  - What to grant: the GitHub App's contents, issues, pull requests, actions, checks and statuses permissions.
- [ ] **Step 2: Bring the design doc in line with what was built.**
  - The effects table uses the planner attempt in `mention:plan-fix:<attempt>` and `mention:revise:<attempt>`.
  - Mention sessions run on GitHub's Auto model.
  - `run_sessions.session_id` is unique only for factory-managed rows, since GitHub may run several sessions in one task.
- [ ] **Step 3: Run** `npm run check`, `npm run coverage` and `npm run build`. Expected: 0 errors, thresholds met, and the build OK.
- [ ] **Step 4: Commit** `docs: GitHub-native team runs`.
