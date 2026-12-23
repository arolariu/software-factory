# Pull Request Checks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the server tests, the portal tests, and a build with E2E on every pull request, and make all three pass reliably.

**Architecture:** Fix two portal bugs and the test settings that fail on a four-core Linux machine. Then add one workflow whose single job runs three ways through a matrix. No server code changes.

**Tech Stack:** GitHub Actions, Vitest 5.1.1 (Node and Chromium), Playwright 1.65.1, Svelte 5 with SvelteKit, `@fontsource/selawik` 5.2.1.

**Spec:** [Checks on every pull request](../specs/2026-12-23-pull-request-checks-design.md)

**Base:** `main` at `5b2e4c2b`, after #178. Line numbers below are for that commit.

**Already tried, in temporary copies and before #178:** each new test below failed without its fix and passed with it. With the portal changes, the existing 2,064 portal tests and all 34 E2E tests passed on Windows. Task 4's settings passed all 3,982 server tests in a four-core Linux container. #178 removed some of those tests, so totals below are described, not counted.

## Global Constraints

- Node 24.22.3 and npm 12.2.3. Dependency versions stay exact. The only new one is the development dependency `@fontsource/selawik` 5.2.1.
- Pull request checks never package, release or publish anything, and never retry a failed test.
- Don't edit `.github/workflows/desktop-ci.yml`.
- Each suite keeps its 95% gates for lines, statements, functions and branches, with no new exclusions.
- Every file added under `src/` needs its own `!path` line in `.containerignore`.
- The credits link keeps the accessible name `<amount> AI credits this week` at every width.
- Every commit ends with `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.
- Don't push, open a pull request or change repository settings without the owner's go-ahead.

## Review Focus

1. The owner opens a run from the middle of a long queue and the page loads slowly: the loading message appears where they're looking, not at the top of the page. Task 1.
2. Some repositories haven't been checked, so the waiting count starts with "≥": the phone header still takes two lines. Task 2.
3. A screen reader on a phone-width screen still reads "this week". Task 2.
4. The test font is missing: the portal tests fail, even on a machine that has Segoe UI. Task 3.

## Files

| File | Change |
|---|---|
| `src/web/shell/AppShell.svelte` | The loading message floats; the credits label loses "this week" |
| `src/web/shell/layout/ShellActivity.svelte` | Adds "this week", hidden from view on narrow screens |
| `src/web/test-fonts.test-helper.ts` (new) | Loads Selawik under the name Segoe UI for portal tests |
| `vitest.ui.config.ts`, `vitest.config.ts`, `package.json`, `package-lock.json` | Test settings, commands and the font package |
| `.github/workflows/pull-request.yml` (new) | The three checks |
| `docs/adr/0025-pull-requests-run-tests-coverage-and-a-build.md` (new) | The proposed decision |

---

### Task 1: Keep your place when the next page is slow

After 150 ms, `loadingView` inserts a `.state-panel` (9rem, 117 px) above the current page. The browser scrolls by the same amount to keep the queue in view. SvelteKit saves the scroll position only when the new page is ready, so it saves the shifted one.

**Files:**
- Modify: `src/web/shell/AppShell.svelte:676` and its `<style>` block
- Modify: `.impeccable/design-full.md` ("Elevation & Depth")
- Test: `src/web/shell/AppShell.e2e.test.ts:567`

- [ ] **Step 1: Slow the next page down in the test `opening work elsewhere preserves my queue`**

Replace the line that presses Enter, after `await expect(link).toBeInViewport({ ratio: 1 });`, with:

```ts
  // A page that takes over 150 ms to load shows a message, which must not move this one.
  await page.route('**/assets/immutable/nodes/*.js', async (route) => {
    await new Promise((done) => setTimeout(done, 400));
    await route.continue();
  });
  await page.keyboard.press('Enter');
  await expect(page.getByText('Loading view…')).toBeInViewport();
  expect(await page.evaluate(() => scrollY)).toBe(48);
```

- [ ] **Step 2: Run it to make sure it fails**

Run: `npm run build && npm run test:browser -- AppShell.e2e.test.ts -g "opening work elsewhere"`
Expected: FAIL with `Expected: 48`, `Received: 165`

- [ ] **Step 3: Float the message in `AppShell.svelte`**

Change the element's class from `sheet state-panel` to `loading sheet`. Keep its text, `role` and `aria-busy`. Add after the `.guide strong` rule:

```css
  /* Takes no space: the current page's scroll position is saved while this shows. */
  .loading {
    position: fixed; z-index: 4; inset-inline: 0; inset-block-start: var(--space-5); margin-inline: auto;
    inline-size: max-content; padding: var(--space-2) var(--space-4); pointer-events: none;
    box-shadow: 0 5px 18px color-mix(in srgb, var(--ink) 20%, transparent);
  }
```

- [ ] **Step 4: Run it repeatedly, then the whole E2E suite**

Run: `npm run build && npm run test:browser -- --repeat-each=10 AppShell.e2e.test.ts -g "opening work elsewhere"`
Expected: `10 passed`

Run: `npm run test:browser`
Expected: `34 passed`

- [ ] **Step 5: Record the rule and commit**

In "Elevation & Depth" of `.impeccable/design-full.md`, add: "Float the loading message over the current page. Never insert a panel that moves it."

Commit: `fix(web): keep the queue position when the next page loads slowly`

---

### Task 2: Keep the phone header on two lines

**Files:**
- Modify: `src/web/shell/AppShell.svelte:657`, `src/web/shell/layout/ShellActivity.svelte:22-24`
- Modify: `.impeccable/design-full.md:228`
- Test: `src/web/shell/AppShell.test.ts:2075`

**Interfaces:**
- `ShellActivity`'s `creditsLabel: string` now holds only the amount, such as `≥ 46.2 AI credits`. The component adds "this week".

- [ ] **Step 1: Write the failing test**

Move the reply function out of `shows top-bar needs-you and weekly credits pills…` into this helper just above it. Use the parameters in both the pulse and the runs summary, and list `uncheckedCount` made-up ids in `uncheckedIds`:

```ts
const busyShell = (needsYouRuns: number, measured: number, uncheckedCount = 0) => (url: string): Response => { /* moved */ };
```

The existing test then calls `show('/overview?repo=rb', undefined, busyShell(2, 46.2))`. Add:

```ts
it('keeps the phone header on two lines when its counts grow', async () => {
  show('/overview?repo=rb', undefined, busyShell(128, 1146.2, 1));
  await expect.element(page.getByRole('button', { name: '≥ 128 need you', exact: true })).toBeVisible();
  await page.viewport(390, 844);
  expect(target.querySelector('header')!.getBoundingClientRect().height).toBeLessThanOrEqual(84);
  await expect.element(page.getByRole('link', { name: '≥ 1,146.2 AI credits this week', exact: true })).toBeVisible();
});
```

- [ ] **Step 2: Run it to make sure it fails**

Run: `npm exec -- vitest run --config vitest.ui.config.ts src/web/shell/AppShell.test.ts`
Expected: FAIL with `expected 99 to be less than or equal to 84`; every other test passes

- [ ] **Step 3: Split the label**

In `AppShell.svelte`, drop " this week" from `creditsLabel`. In `ShellActivity.svelte`, end the link with `{creditsLabel}<span class="period">{' this week'}</span>` and make the popover heading `{creditsLabel} this week`. The space must be inside the expression, because Svelte strips a plain leading space.

At `max-width: 640px`, give `.period` the same declarations as `.sr-only` in `src/web/shell/layout/Rail.svelte:188`.

- [ ] **Step 4: Run the tests again**

Run: `npm exec -- vitest run --config vitest.ui.config.ts src/web/shell/AppShell.test.ts`
Expected: every test passes

- [ ] **Step 5: Record the rule and commit**

At the end of the top bar paragraph in `.impeccable/design-full.md:228`, add: "At 640px and below, hide "this week" in the credits label but keep it in the accessible name."

Commit: `fix(web): keep the phone header on two lines with large counts`

---

### Task 3: Measure portal text the same way on every machine

**Files:**
- Create: `src/web/test-fonts.test-helper.ts`
- Modify: `package.json`, `package-lock.json`, `vitest.ui.config.ts`, `.containerignore`
- Test: `src/web/type-floor.test.ts`, `src/web/shell/ui/MarkdownPreview.test.ts:140`

- [ ] **Step 1: Write the failing test in `type-floor.test.ts`**

```ts
it('measures text with the same font on every machine', ({ onTestFinished }) => {
  const sample = document.createElement('span');
  sample.textContent = 'Handle import pagination for PR';
  sample.style.cssText = "position: absolute; white-space: nowrap; font: 600 13px 'Segoe UI'";
  document.body.append(sample);
  onTestFinished(() => sample.remove());
  // Selawik's width. Segoe UI itself is 193.0 px, so an installed copy can't hide a missing test font.
  expect(sample.getBoundingClientRect().width).toBeCloseTo(195.9, 0);
});
```

- [ ] **Step 2: Run it to make sure it fails**

Run: `npm exec -- vitest run --config vitest.ui.config.ts src/web/type-floor.test.ts`
Expected on Windows: FAIL with `expected 193.015625 to be close to 195.9`

- [ ] **Step 3: Install the font package**

Set `NPM_CONFIG_USERCONFIG` to an empty file first. npm 12 rejects an old setting in the owner's personal config, and that config also points at a private registry.

Run: `npm exec --yes npm@12.2.3 -- install --save-dev --save-exact --ignore-scripts --strict-peer-deps @fontsource/selawik@5.2.1`
Expected: `git diff --stat` shows 1 added line in `package.json` and 10 in `package-lock.json`

- [ ] **Step 4: Load the font and turn off letter rounding**

Create `src/web/test-fonts.test-helper.ts`, and add `!src/web/test-fonts.test-helper.ts` to `.containerignore` beside `!src/web/theme.test.ts`:

```ts
import regular from '@fontsource/selawik/files/selawik-latin-400-normal.woff2?url';
import semibold from '@fontsource/selawik/files/selawik-latin-600-normal.woff2?url';
import bold from '@fontsource/selawik/files/selawik-latin-700-normal.woff2?url';

// Selawik has Segoe UI's letter widths. Under that name it replaces whatever font the machine has.
for (const [weight, url] of [['400', regular], ['600', semibold], ['700', bold]] as const) {
  document.fonts.add(await new FontFace('Segoe UI', `url(${url})`, { weight }).load());
}
```

In `vitest.ui.config.ts`, under `test`:

- `testTimeout: 60_000` and `hookTimeout: 60_000`
- `setupFiles: ['./src/web/test-fonts.test-helper.ts']`
- `provider: playwright({ launchOptions: { args: ['--font-render-hinting=none'] } })`, with a comment that Linux otherwise rounds each letter to whole pixels and wraps text early

- [ ] **Step 5: Let the first image stop before moving the second**

In `MarkdownPreview.test.ts`, in `synchronizes actual-size scrolling…`, add this before `right.scrollLeft = …`:

```ts
  // The arrow key scrolls smoothly. Moving the other image early would add the rest of that scroll.
  for (let still = 0, last = -1; still < 5; last = left.scrollLeft) {
    await new Promise(requestAnimationFrame);
    still = left.scrollLeft === last ? still + 1 : 0;
  }
```

This fails only on Linux, so Task 6 proves it.

- [ ] **Step 6: Run everything this touches**

Run: `npm exec -- vitest run --config vitest.ui.config.ts`
Expected: every test passes, with two more than before this plan

Run: `npm test -- src/server/core/architecture-rules.test.ts` and `npm run check`
Expected: every test passes; 0 errors

- [ ] **Step 7: Commit**

Commit: `test(web): measure portal text with one font on every machine`

---

### Task 4: Fit the server tests to the machine

**Files:**
- Modify: `vitest.config.ts:1-9`, `package.json` (scripts), `CONTRIBUTING.md:71`

**Interfaces:**
- Produces: `npm run coverage:server` and `npm run coverage:web`. `npm run coverage` runs both, in that order.

There's no new test. CI's 15-second timeouts are the failure, and Task 6 repeats those conditions.

- [ ] **Step 1: Change the settings in `vitest.config.ts`**

- `maxWorkers: Math.min(8, availableParallelism())`, importing `availableParallelism` from `node:os`
- `testTimeout: 60_000` and `hookTimeout: 60_000`

Leave the tests that set their own limit alone.

- [ ] **Step 2: Split the coverage command**

```json
"coverage": "npm run coverage:server && npm run coverage:web",
"coverage:server": "vitest run --coverage",
"coverage:web": "vitest run --config vitest.ui.config.ts --coverage",
```

Don't carry over `--testTimeout=15000`. A command-line value would override both configs.

- [ ] **Step 3: Run both suites with coverage**

Run: `npm run coverage`
Expected: both suites pass, with every metric at 95% or more

- [ ] **Step 4: Document the commands and commit**

In the "Coverage" row of `CONTRIBUTING.md`, add `npm run coverage:server` and `npm run coverage:web` for one suite.

Commit: `test: match server test workers to the machine's cores`

---

### Task 5: Run the checks on every pull request

**Files:**
- Create: `.github/workflows/pull-request.yml`, `docs/adr/0025-pull-requests-run-tests-coverage-and-a-build.md`
- Modify: `docs/adr/README.md:77-81`, `docs/adr/0011-one-owner-per-factory-and-every-capability-on.md:47`, `docs/adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md:74`, `CONTRIBUTING.md:121-124`

**Interfaces:**
- Consumes: `npm run coverage:server` and `npm run coverage:web` from Task 4.
- Produces: checks named `Server tests`, `Portal tests` and `Build and E2E`.

- [ ] **Step 1: Create the workflow**

```yaml
name: Pull request

on:
  pull_request:

permissions:
  contents: read

concurrency:
  group: pull-request-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  check:
    name: ${{ matrix.name }}
    runs-on: ubuntu-22.04
    timeout-minutes: 20
    strategy:
      fail-fast: false
      matrix:
        include:
          - name: Server tests
            # Temporary files stay in memory: the suite creates many small databases and Git repositories.
            run: TMPDIR=/dev/shm npm run coverage:server
          - name: Portal tests
            browser: true
            run: npm run coverage:web
          - name: Build and E2E
            browser: true
            run: |
              npm run check
              npm run build
              npm run test:browser
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4
        with:
          persist-credentials: false
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4
        with:
          node-version: 24.22.3
          cache: npm
      - run: npm install --global npm@12.2.3
      - run: npm ci --ignore-scripts --strict-peer-deps
      - if: matrix.browser
        run: npm exec -- playwright install --with-deps chromium
      - name: Run checks
        run: ${{ matrix.run }}
```

- [ ] **Step 2: Lint it**

Run: `go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12`
Expected: no output and exit code 0. This is a one-off check, so don't add the tool to the repository.

- [ ] **Step 3: Write ADR 0025 from `docs/adr/template.md`, with `status: proposed`**

Its Decision section starts with the tag legend used in ADR 0024, then has these rules:

1. Every pull request MUST run three checks: server and shared tests with coverage; portal tests with coverage; and a type check, build and E2E tests. _[settled]_
2. Pull request checks MUST NOT package, release or publish anything. _[settled]_
3. They MUST run on `pull_request` with read-only access and no secrets, because a branch can contain code an agent wrote (ADR 0023). They MUST NOT use `pull_request_target`. _[proposed]_
4. A failed test MUST fail its check. Automatic retries MUST NOT be added. _[proposed]_
5. Merging into `main` SHOULD require all three checks. The owner MAY bypass them. _[proposed]_
6. The Desktop workflow MUST keep testing and packaging each push to `main`. _[proposed]_

Take the considered options from the spec's "Approaches", and don't link the spec, because it's removed when this ships. Under Consequences, note that branch coverage starts within 0.2 points of the gate.

- [ ] **Step 4: Update the documents that point at the reservation**

- `docs/adr/README.md`: remove "Reserved numbers" and add 0025 to the Proposed table, between 0024 and 0029.
- ADR 0011 line 47 and ADR 0031 line 74: link ADR 0025 in place of "planned" and "reserved".
- `CONTRIBUTING.md`, last paragraph: every pull request runs the server tests, portal tests, and a build with E2E; desktop packages are built only on pushes to `main`.

- [ ] **Step 5: Check the links and commit**

Commit first, because the link test only reads tracked files. Amend if it fails.

Commit: `ci: run tests, coverage and a build on every pull request`

Run: `npm test -- src/server/core/architecture-rules.test.ts`
Expected: every test passes

---

### Task 6: Rehearse on a machine like GitHub's

**Files:** none, unless a check fails. Fix a failure in the task that owns the code.

- [ ] **Step 1: Build a throwaway container**

Ubuntu 22.04 with Node 24.22.3, npm 12.2.3, Git from `ppa:git-core/ppa` (22.04's own is too old for the Classic Git tests), and a non-root user. Export the branch with `git -c core.autocrlf=false -c core.eol=lf archive HEAD`, so files keep Unix line endings. Inside, run `npm ci --ignore-scripts --strict-peer-deps`, `playwright install --with-deps chromium`, and commit the files to a new Git repository.

- [ ] **Step 2: Run the three checks on four cores**

Start the container with `--tmpfs /ram:rw,exec,mode=1777,size=6g`, and run each command under `taskset -c 0-3`:

1. `TMPDIR=/ram npm run coverage:server`
2. `npm run coverage:web`
3. `npm run check && npm run build && npm run test:browser -- --repeat-each=3`

Expected: all three exit with 0. The third reports `102 passed`.

- [ ] **Step 3: Remove the container and its image**

---

## Rollout

Every step after the first needs the owner's go-ahead.

1. Remove this plan and its design in a last commit, as `docs/README.md` asks for finished work. ADR 0025 and `CONTRIBUTING.md` keep what lasts.
2. Push the branch and open a pull request with the repository's template. Name the proposed ADR 0025 at the top, and show the loading message and the phone header before and after.
3. Re-run the checks until all three have passed five times in a row. A failure restarts the count.
4. After the merge, make `Server tests`, `Portal tests` and `Build and E2E` required on `main`, with a bypass for the owner.
5. Check that the next Desktop run on `main` passes its tests. Any packaging failure after that is separate work.
