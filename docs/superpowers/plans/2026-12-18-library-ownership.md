# Five Library Replacements Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace bespoke line comparisons, YAML parsing, cache eviction, work queues and cron evaluation while protecting saved data and the owner's control over execution.

**Architecture:** Keep the existing TypeBox, Fastify and Svelte interfaces at the edge of each slice. Only the shared skill reader and job calendar cross tiers; the stores own their data, the portal owns presentation, and the factory continues to claim every scheduled slot. The five sections are independent work packages; ship the two dependent Skills tasks together.

**Tech Stack:** Node 24.22.3, npm 12.2.3, TypeScript 7.0.2 with 6.0.2 tooling, Svelte 5.58.0, Fastify 5.12.8, TypeBox 1.4.7, better-sqlite3 13.2.0, Vitest 5.1.1, Chromium.

**Spec:** [2026-12-18-library-ownership-design.md](../specs/2026-12-18-library-ownership-design.md) (owner approved in conversation on 2026-12-18). Read the numbered section for each task, including the proposed diffs and behavior matrices.

## Global Constraints

- Start from `a126fd19` plus the design and this plan. Use exact production pins `diff@9.0.0`, `lru-cache@11.5.3`, `p-limit@7.3.3`, `croner@11.1.0`; retain `yaml@2.9.1`. Install each new pin with its first consumer, not in a separate dependency commit.
- Use the approved feed, `npm install --save-exact --ignore-scripts --strict-peer-deps <package@version>` and npm's lockfile. Do not relax peer or TypeScript checks. No unrelated dependency churn.
- Keep `src/` slice imports legal, no barrels, at most 1,000 lines per implementation file. Update `.containerignore` for each added, moved or removed source and test file.
- No new framework, shared mutable platform, feature switch, database migration, live proof, automatic external write, blind retry, auth change, or typed HTTP client. No raw documents, tokens, parser messages or personal data in diagnostics.
- Preserve both 95% coverage gates for lines, statements, functions and branches. Tests use synthetic data, local SQLite and controlled promises, not network calls or machine-specific timing assertions.
- Run each task's red command before editing production files. On a fresh worktree, a missing runner is setup, not a failing behavior test: restore with `npm ci --ignore-scripts --strict-peer-deps` and rerun. Use `npm exec -- playwright install chromium` only if absent.
- Before each local commit run `git diff --check`, stage only task files, check `git diff --cached --check`, and append `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>` as the last trailer. Do not push.

## Review Focus

1. A comparison over 2,000 lines must look unavailable, not unchanged; a blank line at exactly the cap must survive (Task 1).
2. A successful `304` can renew verified metadata, but a plain hit must not move the exact 15-minute or 15-second deadline (Task 2).
3. A cancelled repository load queued behind four others must never start a fetch or cancel a different view; a failed blob must not strand later work (Tasks 3-4).
4. A formerly ignored YAML anchor may turn an immutable skill into repair-only content. Saving another role, editing it, or adapting BYOC Markdown must not bypass validation or rewrite its history (Tasks 5-6).
5. An existing OR-day schedule or repeated DST hour can add a real UTC slot on upgrade. Two installations must agree on the minute and dispatch at most once per claimed slot (Tasks 7-8).

---

## File map and measurement

Paths below are repo-relative. Test names in code blocks identify focused cases; assertion excerpts use the enclosing test's setup or the fixtures named in that step.

| Package | Responsibility | Depends on |
|---|---|---|
| 1. `diff` | Shared algorithm and Jobs empty/oversize presentation | No other package |
| 2. `lru-cache` | Two PR snapshot caches, live PR, documentation, verified repo, session caps | No other package |
| 3. `p-limit` | Server validation and hydration, then portal admission | Task 4 uses Task 3's pin |
| 4. `yaml` | Shared reader, repair response, portal and loadout validation | Task 6 consumes Task 5's result |
| 5. Croner | Calendar and scheduler, then preview and upgrade guidance | Task 8 consumes Task 7's instants |

Record the baseline before changing the relevant code. Reuse `scripts/ts-loader.mjs` and Node's `performance.now()` for the pure shared functions. Compare seven measured calls after two warmups, same machine, same fixtures, no console output inside the timed section. Record results outside product source. Keep `package.json`, `package-lock.json`, `docs/architecture/README.md` and `docs/adr/README.md` under one writer at a time.

## 1. Line comparisons

### Task 1: Replace the full LCS matrix and surface unavailable Jobs diffs

**Files:**
- Modify `package.json`, `package-lock.json`, `src/shared/core/line-diff.ts`, `src/shared/core/constants.ts`, `src/web/slices/jobs/components/JobInstructionStudio.svelte`.
- Test `src/shared/core/line-diff.test.ts`, `src/web/slices/jobs/JobsPage.test.ts`; retain artifact drift and skill comparison coverage.

**Interfaces:** Consume `linesOf` and the existing `DiffLine`. Preserve `lineDiff(before: string, after: string, maxLines?: number): DiffLine[] | null` and `formatLineDiff(before: string, after: string, options?: FormatLineDiffOptions): string | null`.

- [ ] **1. Pin observable results.** In the Jobs test use `makeSeededJobs()`, assign `'x\n'.repeat(2001)` to the first job's first version, `installMockApi`, mount and select the Diff tab. In shared tests use repeated lines with a blank line, an isolated replacement, and 2,000 vs 2,001 lines.

```ts
// 'shows an unavailable comparison rather than a blank instruction diff'
await expect.element(page.getByRole('region', { name: 'Instruction line diff' })).toHaveTextContent('Too large to compare');
// 'preserves both sides of an ambiguous diff'
const before = ['a', '', 'b', 'a'], after = ['a', 'b', '', 'a'];
const edits = lineDiff(before.join('\r\n'), after.join('\n'))!;
expect(edits.filter(l => l.kind !== 'added').map(l => l.text)).toEqual(before);
expect(edits.filter(l => l.kind !== 'removed').map(l => l.text)).toEqual(after);
expect(edits.filter(l => l.kind !== 'same')).toHaveLength(2);
expect(lineDiff('a\n'.repeat(1999) + '\n', '')).toHaveLength(2000);
expect(lineDiff('a\n'.repeat(2001), '')).toBeNull();
```

- [ ] **2. Red.** `npm exec -- vitest run --config vitest.ui.config.ts src/web/slices/jobs/JobsPage.test.ts` must fail on the missing notice. Existing shared behavior is the reference, not expected to fail.
- [ ] **3. Implement.** Pin `diff@9.0.0`. Replace only the matrix and reconstruction with `diffArrays(old, next)` and flatten the grouped values as in spec section 3. Keep guards, caps, nulls and formatter. Remove stale LCS comments. Derive version labels separately; compute edits only in the open Diff tab. Preserve the tab/region labels.
- [ ] **4. Green.** Run `npm test -- src/shared/core/line-diff.test.ts src/server/slices/artifacts/github/artifact-github.test.ts` and the red UI command with `src/web/slices/skills/SkillsVersionsAndBundle.test.ts` appended. All pass. Measure 200, 1,000 and 2,000 unique lines with one middle edit; also identical, repeated and fully replaced inputs. Compare the 2,000-line single edit against 106.25 ms and a fresh baseline. Target at least 2x faster. Report full rewrites separately.
- [ ] **5. Commit:** `refactor(shared): delegate line comparisons to diff`.

## 2. Bounded recency

### Task 2: Replace the six manual eviction stores

**Files:** Modify `package.json`, `package-lock.json` and the following pairs under `src/server/slices/`:

| Module | Test |
|---|---|
| `repositories/documentation/github-documentation.ts` | `repositories/documentation/github-documentation.test.ts` |
| `runs/pull-reads.ts` | `runs/module.test.ts` |
| `artifacts/github/access-coordinator.ts` | `artifacts/github/artifact-github.test.ts` |
| `runs/activity/ingest.ts` | `runs/activity/ingest.test.ts` |

**Interfaces:** No exported signature changes. Keep `index`, `invalidate`, `pull`, `pullFile`, `clearRunCaches`, `getCachedVerifiedRepo`, `cacheVerifiedRepo`, `invalidateVerifiedRepo`, `record` and `finalize` on the existing owners.

- [ ] **1. Write recency and deadline tests.** In the documentation suite reuse `fixture()` and `source`, varying `connectionId` against the same synthetic repository. In the PR fixture count `github.pull` calls at ages 14,999 and 15,000 ms. In the verification fixture start the 900,000 ms clock at the last successful `304` write; check expiry on equality without another renewal. Touch a generation before the 257th insert. Finalize a run with multiple adjacent sessions and preserve another run's counters.

```ts
// 'retains a recently read documentation entry under capacity pressure'
const service = createGitHubDocumentation({ fetcher: fixture().fetcher });
const read = (n: number) => service.index({ ...source, connectionId: `c${n}` }, 'example');
for (let n = 0; n < 32; n++) await read(n);
expect((await read(0)).cache).toBe('hit');
await read(32);
expect((await read(0)).cache).toBe('hit');
expect((await read(1)).cache).toBe('miss');
```

- [ ] **2. Red.** `npm test -- github-documentation.test.ts src/server/slices/runs/module.test.ts artifact-github.test.ts src/server/slices/runs/activity/ingest.test.ts` must show the old FIFO victim. Use the existing activity capacity-two test for `A,B,A,C`.
- [ ] **3. Implement.** Declare `lru-cache@11.5.3`. Use a typed `LRUCache` per current factory and `max` of 32, 64 each for the three PR stores, 256 and 512 (activity override retained). Remove `cacheSet`, manual refresh-by-reinsertion and oldest-key deletion. Keep injected clocks and explicit TTL checks, including the exact equality boundary. Snapshot keys/entries before deleting. Preserve the keys, required provider calls, copies, invalidation epoch, live access checks and post-commit behavior from spec section 5.
- [ ] **4. Green.** Repeat step 2, including expiry, bypass, head movement, `401/403`, unchanged and denied revision checks, failed refresh, cap marker deduplication and finalization. Expect no unrelated provider calls, no stale fallback and zero failures.
- [ ] **5. Commit:** `refactor(server): bound disposable read and activity caches with LRU`.

## 3. Work admission

### Task 3: Replace the image queue and blob worker loop

**Files:** Modify `package.json`, `package-lock.json`, `src/server/slices/artifacts/attachments/image-validation.ts`, `src/server/slices/artifacts/metadata-sync/hydrator.ts`, `src/server/slices/artifacts/constants.ts`, `docs/architecture/diagrams/s13-artifact-sync.md`. Test `src/server/slices/artifacts/attachments/image-validation.test.ts` and `src/server/slices/artifacts/metadata-sync/metadata-sync.test.ts`.

**Interfaces:** Keep `validateAttachmentImage(bytes: Uint8Array, declaredMimeType: string)` and `hydrateConnection(requester, connectionId, headSha)` contracts. Internal `processAndRecordFailure(entry: MetadataTreeEntry): Promise<void>` owns the current per-entry error bookkeeping.

- [ ] **1. Pin concurrency.** Use a restored `vi.spyOn` on the Sharp instance prototype's `stats` to hold six real fixture validations, rejecting the first. In `makeArtifactsMock`, feed 17 distinct valid work-item records using the existing `gitBlob` fixture pattern. Hold the last item of the first window, reject one of the first four and resolve the others out of order. Repeat at width 1. Use `Promise.withResolvers` barriers; inspect peak counts, not elapsed time.

```ts
// 'releases an image slot on decode failure'
expect(peakImages).toBe(2);
expect(results.map(r => r.status)).toEqual(['rejected', ...Array(5).fill('fulfilled')]);
// 'bounds submitted hydration windows and keeps successful work'
expect(peakBlobs).toBe(4);
expect(started).toHaveLength(16); // first window stalled, rest of it drained
hold.resolve();
await expect(hydration).rejects.toBe(firstError);
expect(started).toHaveLength(17);
expect(metadata.listSyncedBlobs('conn-1').size).toBe(16);
expect(branches.getForUser('conn-1', requester.id)).toMatchObject({ lastHydratedCommitSha: null });
```

- [ ] **2. Red.** Run `npm test -- image-validation.test.ts metadata-sync.test.ts`. With record 16 still pending, the old worker cursor admits record 17. The image-cap assertion is a preservation check.
- [ ] **3. Implement.** Pin `p-limit@7.3.3`. Create the module-level image limiter with `MAX_CONCURRENT_IMAGE_VALIDATIONS` (2). Keep length/MIME prechecks outside it. In the nonempty changed-blob path, use a per-hydration limiter of `min(changed.length, max(1, maxBlobConcurrency))`, default 4; define `METADATA_WINDOW_MULTIPLIER = 4`. Limit each sorted window, log transient failures individually, record successes and rethrow the first failure after settlement. Keep schema rejection, drift and retry semantics. Reflect the separate budget in S13.
- [ ] **4. Green.** Repeat step 2. Verify the next unchanged poll fetches only the failed record, width 1 peaks at one, and zero/invalid entries never advance a refused head. Compare uniform and staggered 17- and 64-record loads.
- [ ] **5. Commit:** `refactor(artifacts): bound validation and hydration with p-limit`.

### Task 4: Limit portal snapshot reads across overlapping views

**Files:** Modify `src/web/slices/workbench/{scope-sync.ts,constants.ts}`, `docs/architecture/diagrams/s2-connect-a-repository-and-sync.md`. Create `src/web/slices/workbench/scope-sync.test.ts` and allowlist it in `.containerignore`. Exercise `src/web/slices/issues/IssuesSyncAndLaunch.test.ts` and `src/web/slices/pull-requests/PullRequestsQueue.test.ts`.

**Interfaces:** Consume Task 3's `p-limit`. Preserve `loadScopedSnapshots<Item>(targets, pathFor, signal)` and `loadMoreSnapshotPages<Item>(remaining, pathFor, signal)`. Use one module-level limiter for both.

- [ ] **1. Write the overlap test.** Use typed `Connection` rows, a stubbed `fetch` recording `started` paths, and four held requests with release callbacks in `releases: Array<() => void>`. Queue a second load on its own controller and a third independent load. Observe rejections immediately with `const outcomes = Promise.allSettled([firstLoad, cancelledLoad, laterLoad])`, then abort only the second load. Release in reverse order; include one cursor. Reset globals after each case.

```ts
// 'shares four slots across loads without crossing abort signals'
expect(started).toHaveLength(4);
cancelled.abort();
for (const release of releases.reverse()) release();
const [first, stopped, later] = await outcomes;
expect(stopped).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
expect(first.status).toBe('fulfilled');
expect(later.status).toBe('fulfilled');
expect(started).not.toContain('/cancelled?state=open');
expect(peak).toBe(4);
```

- [ ] **2. Red.** `npm exec -- vitest run --config vitest.ui.config.ts scope-sync.test.ts` must show more than four starts before release.
- [ ] **3. Implement.** Set `MAX_CONCURRENT_SNAPSHOT_READS = 4`. Capture path, cursor and trace context when queuing. Check the signal inside the admitted callback before the first fetch, pass it through every page, and check after settlement. Keep one slot per sequential chain of up to 10 pages. Do not clear the shared queue, nest limiters or parallelize Load more. Retain positional results, `AUTH_REQUIRED`, freshness and one `SNAPSHOT_CHANGED` restart. Document the portal-only budget in S2.
- [ ] **4. Green.** Repeat step 2 appending `IssuesSyncAndLaunch.test.ts PullRequestsQueue.test.ts`. For 1, 4 and 30 repositories assert peak `min(4, N)`, input order, partial failure, `401` propagation, no stale view update and no requests after cancellation. Record completion latency and peak versus baseline.
- [ ] **5. Commit:** `perf(web): limit concurrent repository snapshot reads`.

## 4. Skill YAML and repair

### Task 5: Share the YAML reader and separate inspection from execution

**Files:**
- Create `src/shared/slices/skills/frontmatter.ts` and `frontmatter.test.ts`; update `.containerignore`. Modify `src/shared/slices/skills/{schemas.ts,constants.ts}`.
- Modify `src/server/slices/skills/{format.ts,constants.ts,store.ts,routes.ts,module.ts}` and `src/web/slices/skills/{frontmatter.ts,constants.ts,SkillDetail.svelte,components/SkillInfographicPanel.svelte}`.
- Test the shared `schemas.test.ts`, server `format.test.ts`, `store.test.ts`, `routes.test.ts` in those slices, plus `src/web/slices/skills/{inspection.test.ts,SkillsVersionsAndBundle.test.ts}`.

**Interfaces:** Export `readSkillFrontmatter(text: string): SkillHeaderResult`. Include `body: string`, `bodyStart: number | null` (absolute offset), safe scalar lengths and field diagnostics `{ field: string; code: string; line: number }[]`. Discriminate `ok: true` with `frontmatter: SkillFrontmatter`, `escapedHidden: number` and a top-level name replacement span, or `ok: false` without parsed fields. Export `adaptSkillBody(text: string, adapt: (body: string) => string): string` for Task 6, rejecting invalid input. Keep `parseSkill`, `renameSkill` and `skillContentHash`. Add `inspectVersion(requester: Requester, id: string, version: number): SkillVersionFiles` for GET only; `readVersion` remains strict.

- [ ] **1. Write parser tests.** Move supported YAML forms from the refusal list to positive tests in `format.test.ts`. Add shared cases for standard scalar escapes and folding, flow mappings, duplicate keys, unknown lists and aliases under ignored keys. Preserve the exact error, BOM, hidden-character, byte and path cases specified in section 4.

```ts
// 'accepts inline metadata without coercion'
expect(parseSkill(skill(`${ok}\nmetadata: {team: docs, revision: 0123, enabled: true}`)).frontmatter.metadata)
  .toStrictEqual({ team: 'docs', revision: '0123', enabled: 'true' });
// 'refuses an anchor under an unknown key'
expect(() => parseSkill(skill(`${ok}\nextra: &ignored text`)))
  .toThrow(refused({ field: 'SKILL.md', code: 'FRONTMATTER_UNSUPPORTED' }));
// 'does not reserialize an edited name'
expect(renameSkill('---\r\nname: a\r\ndescription: d\r\n...\r\nname: a', 'b'))
  .toBe('---\r\nname: b\r\ndescription: d\r\n...\r\nname: a');
```

- [ ] **2. Write the immutable recovery test.** In the existing `makeStore` SQLite fixture insert `skills`, `skill_versions` and `skill_files` rows for a previously allowed v1 with the unknown anchor above, body `Body`, original UTF-8 bytes and the correct `skillContentHash`. Do not drop triggers. Reuse that seed for GET and loadouts. Add a second case with a mismatched hash. In Chromium reuse `serve`, `open`, `conventions`, `saved` and `versionOf`; prove warning, raw view, companion preservation, conflict, repair and return to the old version.

```ts
// 'allows owner inspection but not reuse of a version needing repair'
expect(store.inspectVersion(owner, id, 1)).toMatchObject({
  version: 1, files, body: 'Body', frontmatter: null, frontmatterProblem: 'SKILL_NEEDS_REPAIR',
});
expect(() => store.inspectVersion(guest, id, 1)).toThrow('ACCESS_DENIED');
expect(() => store.readVersion(owner, id, 1)).toThrow();
expect(() => store.duplicate(owner, id, 'copy')).toThrow('INVALID_SKILL');
expect(store.addVersion(owner, id, { baseVersion: 1, files: md('ok', 'fixed') })).toMatchObject({ version: 2 });
expect(store.inspectVersion(owner, id, 1).frontmatter).toBeNull();
expect(store.readVersion(owner, id, 2).frontmatter.name).toBe('ok');
```

- [ ] **3. Red.** Run `npm test -- src/server/slices/skills/format.test.ts src/server/slices/skills/store.test.ts` before importing the new reader. Expect inline metadata rejection and missing inspection on main. Check the schema test rejects both a null without a warning and a valid frontmatter plus a warning.
- [ ] **4. Implement shared parsing.** Use `yaml@2.9.1` document nodes, `LineCounter`, original header offsets and the options in section 4. Move recognized key policy out of server-only constants. Reject invalid Unicode and prohibited nodes before extraction. Use `isValidSkillName`, type-only shared `SkillFrontmatter`, current budgets and safe line codes. Compute hidden deltas from raw scalar spans. Preserve byte slices in rename and body adaptation.
- [ ] **5. Implement strict reads and inspection.** Delete the bespoke grammar. Split bundle validation/storage from header interpretation once, retaining aggregated errors. Check owner and version first. Only a header-only refusal with an intact envelope, valid files and verified hash can return the closed repair union in the spec. Keep strict `readVersion` returning the non-null variant, `INVALID_SKILL` for invalid saves/duplicates, `NOT_FOUND` for absent data and `INTERNAL_ERROR` for corruption. Do not serialize an exception.
- [ ] **6. Wire the UI.** Delegate only the skill branch of `readFrontmatter` to the shared reader; retain the agent path and inspection lengths. Render the spec's warning using the actual version; guard the null frontmatter, preserve body, raw files, history and drafts. Do not permit invalid duplication. The latest editable version uses the existing save path and `SKILL_CHANGED` resolution. No owner edit for built-ins.
- [ ] **7. Green.** `npm test -- src/shared/slices/skills src/server/slices/skills src/server/slices/plugins/format.test.ts src/server/slices/agents/builtins.test.ts` and `npm exec -- vitest run --config vitest.ui.config.ts src/web/slices/skills src/web/slices/agents` must pass. Verify the valid GET has no extra field, an invalid YAML GET has a visible diagnosis, a damaged file is not returned and all built-ins still load.
- [ ] **8. Commit:** `feat(skills): parse YAML consistently and expose repairable versions`. Keep this work package together with Task 6 for release.

### Task 6: Enforce repair at selection, preview and pin

**Files:** Modify `src/server/slices/{skills,plugins}/store.ts`, `src/server/slices/loadouts/{default-store.ts,run-store.ts}`, `src/shared/slices/loadouts/constants.ts`, `src/web/slices/loadouts/constants.ts` and `docs/architecture/diagrams/l5-plugin-install-to-session.md`. Test `src/server/slices/loadouts/{default-store.test.ts,run-store.test.ts}`, `src/server/slices/plugins/store.test.ts`, `src/server/slices/runs/commands/commands.test.ts`, `src/web/slices/loadouts/DefaultLoadouts.test.ts`.

**Interfaces:** Both owning stores expose `needsSkillRepair(selected: ReadonlyMap<string, number>): ReadonlySet<string>` on the corresponding default-loadout port, from selected ID to exact version, returning affected IDs only. Use Task 5's reader and body adapter. Keep `pinForRun` and the role selection shapes. Add only `SKILL_NEEDS_REPAIR` and `PLUGIN_SKILL_NEEDS_REPAIR` to the preview code list and matching save/preview wording.

- [ ] **1. Test existing vs new selection.** Seed an already-selected invalid head, an unselected plugin with invalid `skills/<name>/SKILL.md` and a separate valid role. Use existing `loadouts.read`, `adding` and `loadouts.update` fixtures to verify atomic refusal, unrelated edit, removal, re-addition and repair. Reuse `readFileText` in the pin test for standalone and embedded YAML and check the actual stored bytes.

```ts
// 'rejects new selection, not retention of the same role selection'
expect(() => loadouts.update(owner, adding(current, 'reviewer', { skills: [id] })))
  .toThrow(expect.objectContaining({ code: 'INVALID_LOADOUT', fields: [
    { field: 'roles.reviewer.skills[1]', code: 'SKILL_NEEDS_REPAIR' },
  ] }));
expect(loadouts.read(owner)).toEqual(current);
expect(loadouts.preview(owner).roles.planner).toMatchObject({ ready: false });
// 'rewrites the skill body, not its YAML'
expect(readFileText('planner', 'skills/guide/SKILL.md'))
  .toBe('---\nname: guide\ndescription: ", submit_plan"\n---\nask_owner\n');
```

- [ ] **2. Red.** `npm test -- src/server/slices/loadouts src/server/slices/plugins/store.test.ts src/server/slices/runs/commands/commands.test.ts`. Expect the invalid addition to succeed or the description to change before the fix.
- [ ] **3. Implement.** Batch header reads per owner with a prepared SQLite `json_each` join over distinct ID/version pairs. Select only root or embedded skill entry documents. Check the settings version before validating additions, preserving stored IDs per role. Keep blocked items visible, permit removal, and use both repair codes for indexed field errors and preview. Recheck source and delivered headers inside pinning, after existing path checks, preserving dedicated built-in substitutions and non-skill Markdown adaptation. Report `CAPABILITY_UNAVAILABLE` on refusal, never rewrite existing pins.
- [ ] **4. Green.** Repeat step 2 and `npm exec -- vitest run --config vitest.ui.config.ts DefaultLoadouts.test.ts SkillsVersionsAndBundle.test.ts`. Check cross-role copy refusal, embedded correction, rollback of run/receipt/pin on late failure, no notification on rollback and unchanged active-run digests. Update the L5 diagram with the refusal before pinning.
- [ ] **5. Commit:** `fix(loadouts): refuse unrepaired skill selections and preserve YAML`.

## 5. Job calendar

### Task 7: Cut over validation and due slots to Croner

**Files:** Modify `package.json`, `package-lock.json`, `src/shared/slices/jobs/{cron.ts,constants.ts,yaml-schema.ts}`, `src/server/slices/jobs/{crud.ts,scheduler/scheduler.ts}`, `src/web/slices/jobs/model.ts`. Test `src/shared/slices/jobs/{cron.test.ts,yaml-schema.test.ts}`, `src/server/slices/jobs/{crud.test.ts,sync.test.ts,scheduler/scheduler.test.ts}`, `src/web/slices/jobs/model.test.ts`. Update `docs/{operations.md,adr/0029-scheduled-jobs-on-the-artifact-branch.md,architecture/diagrams/s15-job-claims.md}`.

**Interfaces:** Replace exported `parseCron`/`ParsedCron` with `isValidCron(expr: string): boolean`. Private `compileSchedule(expr: string, timezone: string): Cron | null` is the only constructor. `previewSchedule(expr: string, timezone: string, from: Date, count?: number): { valid: boolean; instants: number[] }` and `formatPreview(instants: readonly number[], zone: string): string[]` support Task 8. Preserve existing `nextScheduledRuns`, `describeCron`, `validateTimezone`, `dueSlotsInWindow` and `formatUtcSlotKey` signatures.

- [ ] **1. Test changes in a fixed clock.** Replace tests of parsed sets with observable slots. Use `createHarness({ branch, now })` and `makeJobDoc` to seed an active `0 9 1 * 1` job created before 1 December 2026. Verify `branch.readRun(id, 'sched-20261201T0900Z')` once after the 09:05 UTC tick, including concurrent installations. Use `makeVersionDoc` to confirm a cold sync reads immutable `15/20` and `*/90` versions without rewriting them.

```ts
// 'uses Croner fixed and interval DST rules on both sides of a clock change'
const ny = 'America/New_York';
expect(dueSlotsInWindow('30 2 * * *', ny, Date.parse('2026-03-08T06:55Z'), Date.parse('2026-03-08T07:05Z')))
  .toEqual([Date.parse('2026-03-08T07:00Z')]);
expect(dueSlotsInWindow('*/30 1 * * *', ny, Date.parse('2026-11-01T05:00Z'), Date.parse('2026-11-01T06:30Z')))
  .toEqual(['05:00', '05:30', '06:00', '06:30'].map(t => Date.parse(`2026-11-01T${t}Z`)));
// 'retains old numeric steps but rejects non-minute schedules'
expect(nextScheduledRuns('15/20 7 * * *', 'UTC', new Date('2026-12-01T07:14Z')))
  .toEqual(['Tue Dec 1 07:15', 'Tue Dec 1 07:35', 'Tue Dec 1 07:55']);
expect(['@weekly', '0 0 0 * * *', '58-60/5 9 * * *', '0 /2 * * *'].some(isValidCron)).toBe(false);
```

- [ ] **2. Red.** `npm test -- src/shared/slices/jobs/cron.test.ts src/server/slices/jobs/scheduler/scheduler.test.ts` must show the changed day or DST examples fail. Retain tests for fixed fall time, Chatham, `createdAt`, duplicate claims, manual runs and invalid dates.
- [ ] **3. Implement shared evaluation.** Pin `croner@11.1.0`. Guard exactly five fields and 128 characters, reject dates and nicknames, apply the spec's bounds-checked numeric step translation and use `mode: '5-part'`, `domAndDow: false`, `fixedTimeRule: 'single-value'`. Remove set expansion, DST lookbacks and calendar walks. Preserve IANA and display validation. Build a single private `occurrences(schedule: Cron, firstMs: number, lastMs: number, count: number): number[]` using exclusive enumeration from the prior minute, strict progress and an inclusive last minute. Preview ends one minute before the exclusive 366-day horizon. Keep compact description copy.
- [ ] **4. Integrate.** Update syntax callers and web re-exports together. Distinguish validation refusals from valid empty windows. On an invalid persisted schedule, record `INVALID_CRON` or `INVALID_TIMEZONE` with the existing timestamped store diagnostic, skip that job, continue the tick. Handle unexpected evaluator faults explicitly without leaking text. Do not replace slot claims or call Croner's timer methods. Add operator cutover and forward-fix guidance, a proposed amendment to ADR 0029 and the calculator/claim distinction in S15.
- [ ] **5. Green.** `npm test -- src/shared/slices/jobs src/server/slices/jobs` and `npm exec -- vitest run --config vitest.ui.config.ts src/web/slices/jobs/model.test.ts` must pass. Exercise all section 7 rows, explicit AND, overlapping calendar matches, impossible schedules, inclusive limits and invalid-job isolation. Repeat the three preview measurements from section 8. Target at least 2x faster annually; no skipped tests or extra timers.
- [ ] **6. Commit:** `feat(jobs): evaluate stored and new schedules with Croner`.

### Task 8: Share Jobs previews and verify release impact

**Files:** Modify `src/web/slices/jobs/{JobsPage.svelte,model.ts,components/JobContractPane.svelte,components/CronSchedulePresets.svelte}`, `docs/architecture/README.md`, `docs/adr/README.md`. Test `src/web/slices/jobs/{model.test.ts,JobsPage.test.ts}`.

**Interfaces:** Consume Task 7's `previewSchedule` and `formatPreview`. Pass a non-null `ReturnType<typeof previewSchedule>` for the active editor. Keep header, preview and selected display zone separate. Retain paused-job text.

- [ ] **1. Test the preview.** In the existing Jobs harness freeze the date before the New York fall change with `vi.setSystemTime`, restore after the case. Verify a timezone toggle only changes display, the same instants feed the header and editor, invalid input prevents saving and a valid out-of-horizon schedule is not described as malformed. Set the selected active job's contract to `0 9 29 2 *` in UTC from 1 April 2026 for the last assertion.

```ts
// 'shows both UTC offsets during the repeated hour'
const result = previewSchedule('*/30 1 * * *', 'America/New_York', new Date('2026-11-01T04:59Z'));
expect(result.instants).toHaveLength(3);
const labels = formatPreview(result.instants, 'America/New_York');
expect(labels[0]).not.toBe(labels[2]);
expect(formatPreview(result.instants, 'UTC')).toEqual(['Sun Nov 1 05:00', 'Sun Nov 1 05:30', 'Sun Nov 1 06:00']);
// 'does not label a valid leap-day expression as a syntax error'
expect(previewSchedule('0 9 29 2 *', 'UTC', new Date('2026-04-01T00:00Z')))
  .toEqual({ valid: true, instants: [] });
await expect.element(page.getByText('Check cron syntax')).not.toBeInTheDocument();
```

- [ ] **2. Red.** `npm exec -- vitest run --config vitest.ui.config.ts src/web/slices/jobs` must fail on the ambiguous offset labels or the header calling a valid sparse schedule invalid.
- [ ] **3. Implement.** Compute one set of instants per draft change, not per display zone. Render the first in the job zone in the header. Append UTC offsets when local labels collide. Use "No scheduled times in the preview window." for a valid empty preview. Explain day-of-month OR weekday and `+MON` near both inputs. Update the overview and ADR register with actual behavior, no acceptance-status changes.
- [ ] **4. Green.** Repeat step 2. Run `npm ci --ignore-scripts --strict-peer-deps`, `npm run check`, `npm run coverage`, `npm run build`, `npm run test:browser` and `git diff --check`. Expect clean installs, zero diagnostics/failures, both gates at 95% or higher, Vite and server artifacts, and no whitespace errors. Check container and desktop staging with the documented disposable [platform checks](../../operations.md) where available; distinguish unrun proofs from passes.
- [ ] **5. Compare** tracked source against `a126fd19` using section 8's exclusions. Report each package's handwritten additions/deletions, test and lockfile changes separately, initial/lazy chunk gzip sizes, no browser `lru-cache`, no initial Croner, and matched benchmark results. Explain growth or regressions before any extension.
- [ ] **6. Commit:** `feat(web): share and disambiguate scheduled job previews`.
