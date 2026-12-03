# Portal control room, step 2: the shell Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Render today's portal inside the control room's shell: a 208px rail, a 44px top bar with the repository scope picker, search through a command palette, freshness and the account menu, with keyboard paths, and access checks that let one lapsed repository drop out of cross-repository reads alone.

**Architecture:** The server reports each connection's access, lists unchecked repositories in `/api/active-sessions` and `/api/statistics` instead of failing those reads whole, and checks access on `POST /api/access-checks`. In the browser, `AppShell.svelte` becomes the frame. Pure modules in `src/web/shell/` (routes, scope, freshness, commands, keys) feed small components (the rail, the top bar, the scope picker, the palette). A navigation store moves between pages without reloading, and remounts the page on each shell navigation. Pages reach the shell through one Svelte context, `useShell()`, whose standalone defaults let a page still mount alone in its tests.

**Tech Stack:** Svelte 5.58, TypeScript 6, Vite 8, Vitest 5 (browser mode on Playwright Chromium for `src/web`; Node for `src/server` and `src/shared`), Playwright 1.65 for the browser test, TypeBox 1.4, better-sqlite3, Fastify 5.

**Spec:** [`docs/superpowers/specs/2026-11-28-portal-control-room-design.md`](../specs/2026-11-28-portal-control-room-design.md), as it stands on `origin/docs/portal-control-room`. This branch's copy is older, so read it with `git show origin/docs/portal-control-room:docs/superpowers/specs/2026-11-28-portal-control-room-design.md`. Sections: Delivery order row 2; The shell; Commands and keyboard; Live updates, freshness and access; Accessibility; Performance; What this design needs beyond #17 and #21 (access checks, and availability per connection).

**Baseline:** `feat/control-room-1-identity` at `675e2d5`: #22's head `02ed38e`, plus step 1's Tasks 1–2, which add the tokens (`--text-*`, `--space-*`, `--control`, the status hues), the type scale, `.roomy` and `.compact-list`. Paths and line numbers come from `675e2d5`; where a line has moved, find it by the quoted code.

**Not in this step:** step 1's status families, `StatusChip`, time format (`src/web/format/`), Statistics' repository names and `PRODUCT.md`, which step 1 is landing; the needs-you pill, Runs and the run page (step 3); the Overview (4); Issues and Pull requests as scope-aware lists, and New issue (5); Insights (6); skills and MCP servers (8); the event stream and polling.

## Decisions

The spec leaves these to the builder, or they follow from building the shell before steps 3–8. Each is a designer's call.

| Topic | Decision | Why |
| --- | --- | --- |
| Rail targets | Overview: a placeholder at `/overview`. Runs: Active Sessions at `/active-sessions`. Issues and Pull requests: the workbench. Insights: Statistics at `/statistics`. Skills and MCP servers: placeholders at `/settings/skills` and `/settings/mcp-servers`. Settings: `/settings` | Today's equivalent where one exists, and the spec's paths for the stores. A placeholder says what's missing in product words, never a step number |
| Old routes | `/`, `/connections/…`, `/active-sessions`, `/statistics`, `/setup` and `/settings/factory` keep working. `/settings`, `/settings/copilot` and `/settings/repository` render Settings too | The OAuth callbacks land on `/settings/copilot` and `/settings/repository`, which today render the workbench |
| Rail counts | None yet | Runs needing you come with step 3. Nothing counts open issues or PRs across pages today, and skills and servers come with step 8 |
| Picker statuses | Check access, Reconnect and Removing only | "2 need you", "3 running" and "no runs" need step 3's runs read model |
| Top bar | No needs-you pill and no credits | The pill waits for step 3. Credits this week aren't measured: weekly figures cover finished trial tasks only, and run usage has no dates |
| Freshness words | "Read at 12:52", "Synced at 12:49", "Stale since 12:52" and "Unavailable"; another day reads "Read Nov 28, 12:52" | Nothing streams or polls yet, so "Live" and "Polled" would be untrue. A clock time needs no ticking, and doesn't duplicate step 1's relative format |
| Scope value | `?repo=<repository ID>`, remembered in `sessionStorage` under `factory.scope`. A URL without `?repo=` takes the remembered scope, or All | A repository ID is the same for every person, so a shared link resolves against the reader's own connections |
| Scope on the workbench | Narrowed, the workbench shows the scoped repository and hides its repository tabs, and a workbench path naming another repository moves the scope there. Under All it keeps today's tabs | The workbench shows one repository at a time until step 5 |
| Scope on today's reports | Active Sessions filters by it, in place of its own Repository filter; `?repository=` links still work. Statistics narrows its figures to the repository's row, and hides the weekly table and team runs, which have no split by repository | One picker, and nothing claims to be narrowed when it isn't |
| Access checks | The portal asks on load, then every 10 minutes while a tab is open. The server skips a connection checked in the last 5 minutes unless one is named. A run poll counting as a check waits for step 3 | Several tabs stay near one check per 10 minutes. The run engine is being rewritten for GitHub-native runs on #22 |
| Palette | Pages, repositories, and the actions Check access, Connect a repository and Keyboard shortcuts | Runs, issues and PRs join with steps 3 and 5, once they're listed across repositories |
| Modifier option | Alt | Ctrl with a letter clashes with the browser's own shortcuts |
| List keys | J, K and Esc on today's lists; Enter and Space work natively. X waits for selection in step 3 | Today's lists have nothing to select |
| Provider marks | A filled circle for GitHub and a filled square for Azure DevOps, with the provider named in text | No third-party logos in the repository |
| Shortcut setting | Its own Settings group, "Keyboard shortcuts", stored in `localStorage` under `factory.shortcuts` | It has to be reachable signed out too |

## Global Constraints

- Light only. Fonts come from `var(--font-ui)`, and `var(--mono)` for references and provenance. Every `font:` and `font-size:` declaration uses a `--text-*` token, as `src/web/type-floor.test.ts` enforces, so nothing renders below 12px.
- Use step 1's tokens by name, and add no colours. Amber (`--amber-*`) is for decisions the person owes, and step 2 shows none, so no shell surface is amber. Actions take a neutral outline with explicit words.
- Records stay flat and ruled: 1px `--line` dividers, `--radius` corners, and shadows only on overlays (the picker, the palette, the menus and the narrow-window rail).
- The rail is 208px wide and runs the full height. The top bar is 44px tall, in `--chrome`. Page padding is 12–14px by 16–18px. A page title is 20px, weight 680, line height 1.25, letter spacing −0.02em. The current rail entry takes `--selection` and a 2px `--action` rule on its left edge; hover takes the fill alone.
- Below 768 CSS px the rail collapses behind a Menu button in the top bar. At 320 CSS px no page scrolls sideways; wide tables scroll inside their own frames.
- Landmarks: the top bar is the `banner`, the rail holds the `navigation` named "Factory", the page is `main` with `id="workspace"`, and the build provenance is the `contentinfo`. The skip link, "Skip to workspace", comes first.
- Focus is the existing 2px `--link` outline with a 2px offset, and targets are at least 24px. State changes take `--motion`; nothing moves under `prefers-reduced-motion`, and nothing animates on entrance.
- No single key approves, rejects, stops or deletes anything. Ctrl K (⌘K) always opens the palette; the single-character shortcuts follow the person's setting.
- Unknown is never zero: show no count or credit figure that isn't measured.
- Budgets: at most 81,920 bytes of gzipped JavaScript in the entry chunk, and 10,240 bytes of gzipped CSS.
- Don't build step 1's status chips or time format. The rail foot keeps today's raw build time until this branch rebases onto step 1.
- Tests sit beside their module as `<module>.test.ts`. `npm run coverage` keeps 95% lines, statements, branches and functions for both the server and the UI.
- Automation stays Bash; add no PowerShell scripts. Name no other products' repositories in committed files.
- Every commit message ends with these two lines as its last paragraph. In PowerShell: ``git commit -m "<subject>" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`nCopilot-Session: 06029558-d176-4aaa-83fa-3bbe9405d5fd"``.

```text
Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>
Copilot-Session: 06029558-d176-4aaa-83fa-3bbe9405d5fd
```

## Review Focus

1. **Connection IDs that need encoding,** such as `github:123` or `r.1`. Workbench paths carry them encoded (`/connections/github%3A123/issues`), and the rail, the scope, the palette and Back must agree on the decoded ID. Tests: Task 3 (`routeOf`, `railHref`, `lastConnectionOf`) and Task 5 (the scope follows an encoded path).
2. **A remembered scope whose repository is gone or lapsed.** A disconnected repository falls back to All without a notice; an unchecked one shows the Check access state, never an empty list that reads as "no sessions". Tests: Task 5 (`resolveScope`) and Task 7 (narrowed to an unchecked repository).
3. **Typing while shortcuts are on.** Keys typed into an input, a textarea, a select, an editable region or an open dialog never navigate or open anything, while Ctrl K still opens the palette. Tests: Task 10.
4. **Back and forward.** They restore the page and the scope without a reload, and the workbench still restores its own view. Tests: Tasks 3 and 5.
5. **Signed out, and failing reads.** With a `401` from `/api/connections`, the shell still renders, the picker offers only All and Connect a repository, no access check runs, and no unknown-repository notice appears. A `503` from an access check leaves everything as it was until the next check. Tests: Tasks 5 and 7.

---

### Task 1: Report each connection's access, and drop an unchecked repository out alone

**Files:**
- Modify: `src/shared/api/schemas.ts` (the `connections` item at :162, `activeSessions` at :195, `statistics` at :231)
- Modify: `src/server/identity/module.ts` (`connections`, at :305)
- Modify: `src/server/persistence/task-reads.ts` (`authorized` at :116, `activeSessions` at :139, `statistics` at :182)
- Modify: `src/server/runs/reads.ts:137` (`visibleRuns`)
- Modify: `src/server/identity/portal.ts:190` (`activeSessions`)
- Modify: `docs/superpowers/specs/2026-11-26-internal-api-design.md:128`
- Test: `src/server/persistence/task-reads.test.ts`, `src/server/identity/module.test.ts`, `src/server/runs/reads.test.ts`, `src/server/identity/portal.test.ts`, `src/server/http/routes.test.ts`

**Interfaces:**
- Produces:
  - each `ApiDto<'connections'>['items'][number]` gains `access: 'checked' | 'unchecked' | 'denied'`, from `readGrant`'s `valid`, `unverified` and `denied`;
  - `ApiDto<'activeSessions'>` and `ApiDto<'statistics'>` gain `unchecked: { id: string; connectionId: string; name: string; provider: 'github' | 'azure_devops' }[]`: the repositories left out because their access is unverified, in the order `repositories` uses. `id` is the repository ID, as in `repositories`.

- [ ] **Step 1: Write the failing tests.**
  - In `task-reads.test.ts`, the first test also expects `summary.unchecked` to equal `[]`. Replace "fails closed for an unverified eligible connection even if it has no tasks" with:

```ts
it('drops an unchecked connection out of cross-repository reads alone, and names it', () => {
  const { db, grants, reads } = fixture();
  try {
    grants.set('alice-h', 'unverified');
    const summary = reads.activeSessions(requester);
    expect(Value.Check(ApiSchemas.activeSessions, summary)).toBe(true);
    expect(summary.repositories).toEqual([{ id: 'r', name: 'Published', provider: 'github' }]);
    expect(summary.unchecked).toEqual([{ id: 'h', connectionId: 'alice-h', name: 'Hidden', provider: 'github' }]);
    expect(summary.sessions.map(({ sessionId }) => sessionId)).toEqual(['unknown', 'ask']);
    const stats = reads.statistics(requester);
    expect(Value.Check(ApiSchemas.statistics, stats)).toBe(true);
    expect(stats).toMatchObject({ activeTasks: 3, repositories: [{ repoId: 'r' }], unchecked: [{ id: 'h', connectionId: 'alice-h' }] });
    grants.set('alice-r', 'unverified');
    expect(() => reads.task(requester, 'ask')).toThrow('ACCESS_UNVERIFIED');
    expect(() => reads.tasks(requester, 'alice-r', { state: 'active' })).toThrow('ACCESS_UNVERIFIED');
  } finally { db.close(); }
});
```

  - In `module.test.ts`, "keeps Copilot grants separate and expires repository access at exactly 15 minutes": the connection read after connecting has `access: 'checked'`; after `now += 900_000`, `identity.connections(requester).items[0]` matches `{ state: 'connected', access: 'unchecked' }`; after `markConnectionDenied`, it matches `{ state: 'needs_auth', access: 'denied' }`.
  - In `runs/reads.test.ts`, add "leaves a run on an unchecked connection out of the cross-repository reads": create a run on `conn` and move it to `awaiting_approval`, then `grants.set('conn', 'unverified')`. Expect `reads.activeSessions(alice)` to equal `[]` and `reads.statistics(alice)` to match `{ active: 0 }`, while `reads.detail(alice, runId)` still returns the run.
  - Add `unchecked: []` to every active-sessions and statistics body that a test builds or compares exactly, in `routes.test.ts` (`empty` and the `statistics` fixture) and `portal.test.ts` (the two `toEqual` reads of `/api/active-sessions`).

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run src/server/persistence/task-reads.test.ts src/server/identity/module.test.ts src/server/runs/reads.test.ts`
Expected: FAIL. `unchecked` and `access` are undefined, and the unchecked connection still throws `ACCESS_UNVERIFIED`.

- [ ] **Step 3: Implement.**
  - **Schemas:** a `withheld` object, `{ id, connectionId: id, name: nonempty, provider }`. `activeSessions` and `statistics` add `unchecked: Type.Array(withheld)`, and the `connections` item adds `access: names('checked', 'unchecked', 'denied')`.
  - **`identity.connections`** reads `readGrant` once per row and maps it to both `state` and `access`.
  - **`task-reads.ts`:** `authorized(requester)` returns `{ visible, unchecked }`. A `valid` connection is visible, an `unverified` one is unchecked, and a `denied` one is neither. The per-repository reads (`task`, `tasks`, `issueTask`) keep throwing `ACCESS_UNVERIFIED`.
  - **`runs/reads.ts`:** `visibleRuns` keeps a run only while `deps.access(run.connectionId, requester) === 'valid'`, with a one-line comment: cross-repository reads count only repositories whose access is checked. `visible` is unchanged.
  - **`portal.ts`:** `activeSessions` spreads the task summary, so `unchecked` passes through beside the merged `repositories` and `sessions`.
  - **The internal API design:** replace the sentence "If an otherwise eligible connection's access is unverified, return `503 ACCESS_UNVERIFIED` for the whole summary rather than a partial count." with "An otherwise eligible connection whose access is unverified drops out of the summary alone, and the summary names it under `unchecked` ([portal control room](2026-11-28-portal-control-room-design.md#live-updates-freshness-and-access))."

- [ ] **Step 4: Run the checks and the server suite**

Run: `npm run check && npm test`
Expected: PASS.

- [ ] **Step 5: Commit** `feat: drop an unchecked repository out of cross-repository reads alone`

### Task 2: Check access on request

**Files:**
- Create: `src/server/repositories/access-checks.ts`, `src/server/repositories/access-checks.test.ts`
- Modify: `src/shared/api/schemas.ts` (adds `accessCheck`), `src/server/http/portal-modules.ts` (`repositories.checkAccess`), `src/server/http/routes.ts` (the route), `src/server/identity/module.ts` (`accessCheckedAt`), `src/server/identity/portal.ts` (wiring, and `teamRunPortal`'s transport in its test)
- Test: `src/server/http/routes.test.ts`, `src/server/identity/module.test.ts`, `src/server/identity/portal.test.ts`

**Interfaces:**
- Consumes: Task 1's `access` on each connection.
- Produces:
  - `ApiSchemas.accessCheck = object({ connectionId: Type.Optional(id) })`;
  - `POST /api/access-checks` with an `accessCheck` body, checked like every command (`command(request)`: a requester, the CSRF token and the origin), answering `200` with `ApiDto<'connections'>` as it stands after the check;
  - `PortalModules['repositories']['checkAccess']: (requester: Requester, connectionId: string | null) => Result<ApiDto<'connections'>>`;
  - `identity.accessCheckedAt(connectionId: string, requester: Requester): number | null`: when the connection's access was last verified for its current generation, or `null` when it never was, or it's denied;
  - in `access-checks.ts`:

```ts
export const recentCheck = 5 * 60_000;
export interface AccessCheckPorts {
  connections(requester: Requester): ApiDto<'connections'>;
  resolve(id: string, requester: Requester): RepositoryAccess | undefined;
  checkedAt(id: string, requester: Requester): number | null;
  verify(connection: RepositoryAccess, requester: Requester): Promise<void>;
  deny(id: string, requester: Requester, generation: number): void;
  recordVerification(id: string, requester: Requester, generation: number): void;
  now?: () => number;
}
export function createAccessChecks(ports: AccessCheckPorts):
  (requester: Requester, connectionId: string | null) => Promise<ApiDto<'connections'>>;
```

What a check does:
- **Which connections:** a named `connectionId` must be one of the requester's connections, or the call rejects with `NOT_FOUND`, and it's checked whatever its age. Without one, every connection whose `access` isn't `denied`, whose `state` isn't `removing`, and whose `checkedAt` is `null` or at least `recentCheck` ms old.
- **One check:** resolve the connection, `verify` it, then `recordVerification` with the generation it resolved. `ACCESS_DENIED` from `resolve` or `verify` calls `deny` with that generation. Any other failure leaves the connection as it was. Checks run concurrently, and one failing never stops another.
- **The answer:** `ports.connections(requester)`, read after every check has settled.

In `portal.ts`, the ports are `identity.connections`, `identity.repositoryContext`, `identity.accessCheckedAt`, the existing `verifyConnection`, `identity.markConnectionDenied` and `identity.markConnectionVerified`.

- [ ] **Step 1: Write the failing tests.**
  - `access-checks.test.ts`, with fake ports over three connections (`a` checked 1 minute ago, `b` checked 20 minutes ago, `c` never) and `now: () => 1_800_000`:
    - "checks only connections that weren't checked recently": with `null`, `verify` runs for `b` and `c` but not `a`, each is recorded with its generation, and the answer is the listed connections;
    - "checks a named connection whatever its age": with `'a'`, only `a` is verified;
    - "marks a denied repository, and leaves a failed check as it was": `verify` rejects `new ApiFailure('ACCESS_DENIED')` for `b` and `new ApiFailure('PROVIDER_ERROR')` for `c`; `deny` is called with `b` and its generation, `recordVerification` with neither, and the call still resolves;
    - "skips denied and removing connections": a connection with `access: 'denied'` and one with `state: 'removing'` aren't verified;
    - "refuses a connection that isn't the requester's": `'missing'` rejects with `NOT_FOUND`, and nothing is verified.
  - `routes.test.ts`, with the fixture's `repositories.checkAccess` returning `{ items: [] }`:

```ts
it('checks access only as a verified command', async () => {
  const f = fixtures();
  const app = await server(f);
  const post = (payload: object, requestHeaders: Record<string, string> = headers) =>
    app.inject({ method: 'POST', url: '/api/access-checks', headers: requestHeaders, payload });
  expect((await post({}, { cookie })).statusCode).toBe(403);
  const all = await post({});
  expect(all.statusCode).toBe(200);
  expect(all.json()).toEqual({ items: [] });
  expect(f.repositories.checkAccess).toHaveBeenLastCalledWith(requester, null);
  await post({ connectionId: 'c' });
  expect(f.repositories.checkAccess).toHaveBeenLastCalledWith(requester, 'c');
  expect((await post({ connectionId: 'c', extra: true })).statusCode).toBe(400);
});
```

  - `module.test.ts`: `accessCheckedAt` returns the connect time, `1_000`, after connecting, and `null` after `markConnectionDenied`.
  - `portal.test.ts`: `teamRunPortal`'s transport also answers `/repos/me/disposable` with `{ id: 91, name: 'disposable', owner: { id: 42, login: 'me' } }`, `/user/installations` with `{ installations: [{ id: 13, account: { id: 42 }, permissions: { issues: 'read', pull_requests: 'read' } }] }`, and `/user/installations/13/repositories` with `{ repositories: [{ id: 91 }] }`. Add "checks a lapsed repository's access and brings it back": set `access_verified_at = 0` in `connection_access`; `GET /api/connections` reports `access: 'unchecked'`, and `GET /api/active-sessions` lists `{ id: connection.repoId, connectionId: connection.id, name: 'disposable', provider: 'github' }` under `unchecked`. Then `POST /api/access-checks` with `{}` answers it `checked`, and `/api/active-sessions` lists it under `repositories` with `unchecked: []`.

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run src/server/repositories/access-checks.test.ts src/server/http/routes.test.ts src/server/identity`
Expected: FAIL. The module, the route and `accessCheckedAt` don't exist yet.

- [ ] **Step 3: Implement** `createAccessChecks`, `accessCheckedAt`, the schema, the port and the route, and wire them in `portal.ts`.

- [ ] **Step 4: Run the checks and the server suite**

Run: `npm run check && npm test`
Expected: PASS.

- [ ] **Step 5: Commit** `feat: check repository access on request`

### Task 3: The shell frame

**Files:**
- Create: `src/web/shell/routes.ts`, `src/web/shell/routes.test.ts`, `src/web/shell/navigation.svelte.ts`, `src/web/shell/navigation.test.ts`, `src/web/shell/context.ts`, `src/web/shell/icons.ts`
- Create: `src/web/shell/Rail.svelte`, `src/web/shell/TopBar.svelte`, `src/web/shell/PageHeader.svelte`, `src/web/shell/PlaceholderPage.svelte`
- Modify: `src/web/AppShell.svelte` (rewrite), `src/web/AppShell.test.ts` (rewrite), `src/web/main.test.ts`, `src/web/AppShell.e2e.test.ts`
- Modify: `src/web/Workbench.svelte` (the `AUTH_REQUIRED` copy at :51; `navigate` at :168)

**Interfaces:**
- Produces:

```ts
// routes.ts
export type PageId = 'workbench' | 'active-sessions' | 'statistics' | 'settings' | 'overview' | 'skills' | 'mcp-servers' | 'not-found';
export type RailId = 'overview' | 'runs' | 'issues' | 'pull-requests' | 'insights' | 'skills' | 'mcp-servers' | 'settings';
export type WorkbenchView = 'issues' | 'pull-requests' | 'runs';
export interface Route {
  page: PageId;
  rail: RailId | null;
  title: string;                 // the page's h1, and the document title before " · Software Factory"
  scoped: boolean;               // the page narrows by ?repo=: true for active-sessions and statistics only
  connectionId: string | null;   // a workbench path's connection, decoded
  view: WorkbenchView | null;    // a workbench path's view
}
export function routeOf(url: URL): Route;
export interface RailEntry { id: RailId; label: string; icon: IconName; group: 'work' | 'factory' }
export const railEntries: readonly RailEntry[];
export interface RailTargets {
  scope: string | null;                                        // a repository ID; null for all repositories
  connections: readonly { id: string; repoId: string }[];
  lastConnectionId: string | null;
}
export function railHref(id: RailId, targets: RailTargets): string;
export function workbenchHref(connectionId: string, view: WorkbenchView, state?: string): string;
export function lastConnectionOf(saved: string | null): string | null;

// navigation.svelte.ts
export interface Navigation {
  readonly url: URL;
  readonly visit: number;        // increases on every navigation that remounts the page
  go(href: string, options?: { replace?: boolean; remount?: boolean }): void;
  sync(): void;                  // a page changed the URL itself with pushState or replaceState
  dispose(): void;
}
export function createNavigation(): Navigation;

// context.ts
export interface ShellPorts { locationChanged(): void }
export function provideShell(ports: ShellPorts): void;
export function useShell(): ShellPorts;   // the shell's ports, or standalone no-ops when a page mounts alone
export function shellContext(ports: Partial<ShellPorts>): Map<unknown, unknown>;   // a mount() context for tests
```

- `icons.ts` exports `type IconName` and `icons: Record<IconName, string>`, path data for a 24 × 24 view box drawn at 16px with 1.5px round strokes:

| Name | Path |
| --- | --- |
| `overview` | `M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z` |
| `runs` | `M3 12h4l3-7 4 14 3-7h4` |
| `issues` | `M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2z` |
| `pull-requests` | `M6 8v8M8 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM8 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM20 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM18 16V9a3 3 0 0 0-3-3h-4m2-2-2 2 2 2` |
| `insights` | `M4 20V4m0 16h16M8 16v-4m5 4V8m5 8v-6` |
| `skills` | `M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h11` |
| `mcp-servers` | `M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01` |
| `settings` | `M4 7h16M4 17h16M9 4v6m6 4v6` |
| `search` | `M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zm9 16-4-4` |
| `menu` | `M4 6h16M4 12h16M4 18h16` |
| `chevron` | `m6 9 6 6 6-6` |
| `check` | `m5 12 5 5L20 7` |
| `plus` | `M12 5v14M5 12h14` |

- Components:
  - `Rail.svelte`: `{ route: Route; hrefs: Record<RailId, string>; build: ApiDto<'build'> | null; open: boolean; onClose: () => void }`. It holds the brand (an "SF" mark on `--action`, then "Software Factory"), `<nav aria-label="Factory">` with the work entries, the label "Factory" and its three entries, and the foot: a `<footer>` holding today's provenance markup, unchanged.
  - `TopBar.svelte`: `{ railOpen: boolean; onMenu: () => void; start?: Snippet; end?: Snippet }`. A `<header>` holding the Menu button (`aria-label="Menu"`, `aria-expanded`, `aria-controls="rail"`, shown only below 768 CSS px), then `start`, a flexible gap, then `end`.
  - `PageHeader.svelte`: `{ title: string; context?: string; controls?: Snippet; actions?: Snippet }`. One wrapping row: the `<h1>`, the controls, the context line in `--muted`, then the actions pushed to the end.
  - `PlaceholderPage.svelte`: `{ page: 'overview' | 'skills' | 'mcp-servers' | 'not-found'; hrefs: Record<RailId, string> }`. A `PageHeader` with the route's title, then a `.state-panel` with this copy and links:

| Page | Heading | Text | Links |
| --- | --- | --- | --- |
| `overview` | "The Overview isn't here yet" | "It will show what needs you, what's moving and what it cost, once runs are tracked across repositories. Until then, Runs lists the sessions that need you, and Insights shows outcomes and credits." | Runs, Insights |
| `skills` | "Skills aren't available yet" | "The skill store, where you'll keep the skills that runs on your own compute receive, isn't on this instance yet." | Settings |
| `mcp-servers` | "MCP servers aren't available yet" | "The MCP server store, where you'll keep the tool servers that runs on your own compute receive, isn't on this instance yet." | Settings |
| `not-found` | "There's no page at this address" | "Check the link, or choose a page from the rail." | Issues |

`routeOf` strips one trailing slash, and maps paths as follows. A connection ID is decoded with `decodeURIComponent` and must match `^${opaqueIdSegment}$`; a malformed or invalid ID is `not-found`.

| Path | `page` | `rail` | `title` | `view` |
| --- | --- | --- | --- | --- |
| `/`, `/connections`, `/connections/:id` | `workbench` | `issues` | Issues | `issues` |
| `/connections/:id/issues`, `/connections/:id/tasks` | `workbench` | `issues` | Issues | `issues` |
| `/connections/:id/pull-requests` | `workbench` | `pull-requests` | Pull requests | `pull-requests` |
| `/connections/:id/runs` | `workbench` | `runs` | Active runs | `runs` |
| `/active-sessions` | `active-sessions` | `runs` | Active Sessions | — |
| `/statistics` | `statistics` | `insights` | Statistics | — |
| `/setup`, `/settings`, `/settings/factory`, `/settings/copilot`, `/settings/repository` | `settings` | `settings` | Settings | — |
| `/overview` | `overview` | `overview` | Overview | — |
| `/settings/skills` | `skills` | `skills` | Skills | — |
| `/settings/mcp-servers` | `mcp-servers` | `mcp-servers` | MCP servers | — |
| anything else | `not-found` | `null` | Page not found | — |

`railHref`, where "the target connection" is the scoped repository's connection, else `lastConnectionId` while it's listed, else the first listed connection:
- `overview`: `/overview`; `skills`: `/settings/skills`; `mcp-servers`: `/settings/mcp-servers`; `settings`: `/settings`;
- `runs`: `/active-sessions`, and `insights`: `/statistics`, each with `?repo=<encoded scope>` while a scope is set;
- `issues`: `workbenchHref(target, 'issues', 'open')`; `pull-requests`: `workbenchHref(target, 'pull-requests', 'active')`; each is `/` when there's no target connection.

`workbenchHref(id, view, state)` is `/connections/${encodeURIComponent(id)}/${view}`, plus `?state=<state>` when given. `lastConnectionOf` reads the workbench's `sessionStorage` value `factory.last-workbench` and returns the decoded connection ID of a `/connections/<id>/…` path, or `null`.

`AppShell.svelte`:
- `createNavigation()`; `route = routeOf(navigation.url)`; `hrefs` from `railHref` with no scope or connections yet, and `lastConnectionOf(sessionStorage.getItem('factory.last-workbench'))`, recomputed whenever the URL changes;
- `provideShell({ locationChanged: navigation.sync })`;
- intercepts a click on a same-origin `<a>` whose path doesn't start with `/api/`, `/auth/` or `/assets/` and calls `navigation.go`. It leaves alone a click that's already `defaultPrevented`, isn't the main button, holds a modifier key, opens another target or a download, or only moves to a hash on the current page, such as the skip link;
- renders the page in `{#key `${route.page}:${navigation.visit}`}`: `Workbench`, `ActiveSessions`, `Statistics`, `Management` for `settings`, otherwise `PlaceholderPage`;
- after a navigation that changes the key, but not on the first render, focuses `main`;
- sets `document.title` to `${route.title} · Software Factory`;
- closes the narrow-window rail on any navigation and on Escape, returning focus to the Menu button; opening it focuses the first rail link;
- keeps today's `/api/build` read for the rail foot, with its abort on unmount.

Layout: a grid with the rail in a 208px first column across both rows, the top bar (44px) and `main` in the second. `main` is padded 13px by 17px. Below 768 CSS px the grid is one column, the rail is hidden unless open, and when open it's fixed at the left over the page, full height, with a shadow and a backdrop that closes it. The top bar wraps rather than overflowing at 320 CSS px.

In `Workbench.svelte`, `AUTH_REQUIRED` reads "Signed out. Use Settings to sign in.", and `navigate` calls `useShell().locationChanged()` after its `history.pushState`.

- [ ] **Step 1: Write the failing tests.**
  - `routes.test.ts`:
    - `routeOf` over the table above, including `/connections/github%3A123/issues` (connection `github:123`), `/connections/r.1/runs?run=x`, `/settings/` (Settings), `/connections/%E0%A4%A/issues` and `/connections/a/b/c` (both `not-found`);
    - `railHref` with `{ scope: null, connections: [{ id: 'a', repoId: 'ra' }, { id: 'b:1', repoId: 'rb' }], lastConnectionId: 'b:1' }`: Issues is `/connections/b%3A1/issues?state=open`, Pull requests `/connections/b%3A1/pull-requests?state=active`, Runs `/active-sessions` and Insights `/statistics`. With `lastConnectionId: 'gone'`, Issues uses `a`. With no connections, Issues and Pull requests are `/`. With `scope: 'rb'` and `lastConnectionId: 'a'`, Issues uses `b:1`, Runs is `/active-sessions?repo=rb` and Insights `/statistics?repo=rb`;
    - `lastConnectionOf`: `'/connections/github%3A123/pull-requests?state=active'` and `'/connections/github:123/issues?state=open'` give `'github:123'`; `'/connections/github%2F123/issues'`, `'/statistics'` and `null` give `null`.
  - `navigation.test.ts`: `go` pushes an entry, updates `url` and increases `visit`; `{ replace: true }` replaces the entry; `{ remount: false }` keeps `visit`; `sync` reads a location a test changed with `history.pushState`; `history.back()` updates `url` without changing `visit`; after `dispose`, a `popstate` changes nothing.
  - `AppShell.test.ts` (rewritten; keep the six provenance tests, now reading the rail's `footer`):
    - "lists the rail's entries in order": the `navigation` named "Factory" holds the links Overview, Runs, Issues, Pull requests, Insights, Skills, MCP servers and Settings, with "Factory" between Insights and Skills;
    - it.each over `/`, `/connections/r.1/pull-requests?state=active`, `/connections/r.1/runs`, `/active-sessions`, `/statistics`, `/setup`, `/settings/copilot`, `/overview`, `/settings/skills`, `/settings/mcp-servers` and `/nowhere`: the matching rail link has `aria-current="page"` (none for `/nowhere`), and `document.title` is the route's title followed by " · Software Factory";
    - "moves between pages without reloading": from `/active-sessions`, clicking Insights shows `/statistics`, fetches `/api/build` only once, and focuses `main`; `history.back()` shows Active Sessions again;
    - "follows the workbench's own view links": from `/connections/r.1/issues?state=open`, clicking the workbench's "Active PRs" link marks Pull requests current without the workbench reading `/api/connections` again, so it wasn't remounted;
    - "shows the placeholders and the missing page": `/overview`, `/settings/skills`, `/settings/mcp-servers` and `/nowhere` each show their heading and text from the table, and the links it names;
    - "collapses the rail behind Menu below 768 CSS px": at 700 × 720 the rail's links aren't visible and Menu has `aria-expanded="false"`; clicking Menu shows them and focuses Overview; Escape hides them and focuses Menu. At 768 × 720, Menu isn't visible and the rail is.
  - `main.test.ts` expects `nav[aria-label="Factory"]` instead of the "Software Factory" heading.
  - `AppShell.e2e.test.ts`: at `/connections/example/issues`, the rail's Issues link is current, "Signed out. Use Settings to sign in." shows, `banner` and `contentinfo` are visible, Tab then Enter on "Skip to workspace" focuses `main`, and clicking the rail's Insights shows the title "Statistics · Software Factory" at `/statistics`. Nothing scrolls sideways at 1080, 390 or 320 CSS px wide. At 390, Menu opens the rail, and Escape closes it and focuses Menu.

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell src/web/AppShell.test.ts src/web/main.test.ts`
Expected: FAIL. The shell modules don't exist yet.

- [ ] **Step 3: Implement** the modules, the components and the new `AppShell`.

- [ ] **Step 4: Run the checks and the UI suite**

Run: `npm run check && npx vitest run --config vitest.ui.config.ts`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): put the portal in the control room's rail and top bar`

### Task 4: Title each page by what it shows

**Files:**
- Modify: `src/web/Workbench.svelte` (the header at :265–272), `src/web/ReportFrame.svelte`, `src/web/ActiveSessions.svelte:137`, `src/web/Statistics.svelte:8`, `src/web/settings/Management.svelte` (the header at :241–245, and the `.settings-head` rules at :431, :436 and :458)
- Test: `src/web/Workbench.test.ts`, `src/web/ActiveSessions.test.ts`, `src/web/Statistics.test.ts`, `src/web/settings/Management.test.ts`, `src/web/AppShell.test.ts`, `src/web/AppShell.e2e.test.ts`

**Interfaces:**
- Consumes: Task 3's `PageHeader`.
- Produces: `ReportFrame` takes `{ title: string; context: string; report; children }`.

Each page renders one `PageHeader` above its sheet:

| Page | Title | Context | Actions |
| --- | --- | --- | --- |
| Workbench | Issues, Pull requests or Active runs, by its view | "All repositories · showing <name>", with the selected connection's name; "All repositories" before one is selected | none; Refresh list and Sync stay in the toolbar |
| Active Sessions, Statistics (through `ReportFrame`) | Active Sessions, Statistics | "All repositories" | today's "Last read" and Refresh |
| Settings (`Management`) | Settings | "Sign-in, repository connections, Copilot and team runs" | none |

The workbench drops its "Manage connections" link, since Settings is in the rail. Sections lose their `aria-labelledby`, which pointed at the old `h2` headings.

- [ ] **Step 1: Write the failing tests.**
  - `Workbench.test.ts`, "titles the page by its view": at `/connections/r.1/issues?state=open` the level-1 heading is "Issues" and the context reads "All repositories · showing Factory"; at `?state=active` on pull requests it's "Pull requests"; on runs, "Active runs".
  - `ActiveSessions.test.ts` and `Statistics.test.ts`: the level-1 heading is the page's title, the context reads "All repositories", and Refresh is still offered.
  - `Management.test.ts`: the level-1 heading is "Settings", with the context line above.
  - `AppShell.test.ts`: each route in the Task 3 table renders exactly one `h1`, whose text is the route's title.
  - `AppShell.e2e.test.ts`: the level-1 heading "Issues" is visible.

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/Workbench.test.ts src/web/ActiveSessions.test.ts src/web/Statistics.test.ts src/web/settings src/web/AppShell.test.ts`
Expected: FAIL. The pages still title themselves with `h2`.

- [ ] **Step 3: Implement** the headers.

- [ ] **Step 4: Run the checks and the UI suite**

Run: `npm run check && npx vitest run --config vitest.ui.config.ts`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): title each page by what it shows`

### Task 5: The scope picker, and the workbench under a scope

**Files:**
- Create: `src/web/shell/scope.ts`, `src/web/shell/scope.test.ts`, `src/web/shell/ScopePicker.svelte`, `src/web/shell/ScopePicker.test.ts`
- Modify: `src/web/shell/context.ts`, `src/web/AppShell.svelte`, `src/web/Workbench.svelte` (`selectView` at :139, the repository tabs at :274, the page header)
- Test: `src/web/AppShell.test.ts`, `src/web/Workbench.test.ts`

**Interfaces:**
- Consumes: Task 1's `ApiDto<'connections'>`, with `access`; Task 3's `routeOf`, `railHref`, `workbenchHref`, `Navigation` and `ShellPorts`.
- Produces:

```ts
// scope.ts
export const scopeStorageKey = 'factory.scope';
export type Connection = ApiDto<'connections'>['items'][number];
export function requestedScope(url: URL, route: Route): string | undefined;   // a nonempty ?repo=
export function resolveScope(input: {
  route: Route; requested: string | undefined; stored: string | null; connections: readonly Connection[] | null;
}): { repoId: string | null; unknown: boolean };
export function canonicalUrl(url: URL, route: Route, repoId: string | null): URL | null;   // null when unchanged
export function repositoryLabel(connection: Pick<Connection, 'name' | 'repositoryUrl'>): string;
```

- `ShellPorts` gains `readonly scope: string | null` (a repository ID, or `null` for all repositories), `readonly scopeName: string | null` (the scoped connection's `name`) and `setScope(repoId: string | null): void`. Standalone: `null`, `null` and a no-op.
- `ScopePicker.svelte`: `{ connections: readonly Connection[] | null; scope: string | null; open: boolean ($bindable); onChoose: (repoId: string | null) => void }`.

`resolveScope`, first rule that applies:
1. `connections` is `null` (not read yet, or signed out): `{ repoId: requested ?? stored, unknown: false }`.
2. A workbench route whose `connectionId` is listed, while `requested ?? stored` isn't `null`: that connection's `repoId`.
3. `requested` is set: that repository when a listed connection has it as `repoId`; otherwise `{ repoId: null, unknown: true }`.
4. `stored` names a listed repository: it; otherwise `null`.

`canonicalUrl`: on a `route.scoped` page, the URL with `repo` set to the repository ID, or removed for `null`; on any other page, the URL without `repo`. `repositoryLabel`: the URL path's owner and name for GitHub (`https://github.com/contoso/catalog-api` → `contoso/catalog-api`), the project and name for Azure DevOps (`https://dev.azure.com/org/project/_git/web` → `project/web`), otherwise `name`.

`AppShell.svelte`:
- reads `GET /api/connections` once on mount, and keeps its items only on success, so they stay `null` when signed out or failing;
- derives the scope with `resolveScope`. The remembered value is shell state, initialised from `sessionStorage`. Once connections are known, a resolved scope that differs from it is remembered (written to `factory.scope`, or removed for `null`), and `canonicalUrl`'s URL, when there is one, replaces the current entry with `go(href, { replace: true, remount: false })`;
- when resolution says `unknown`, shows "That link's repository isn't one of your connections, so all repositories are shown." in a `<p class="notice" role="status">` above the page, until the next navigation that remounts the page;
- `setScope(repoId)` remembers it, then: on the workbench with a repository, goes to `workbenchHref` of its connection with the same view, keeping the `state` parameter; on the workbench with `null`, stays; on a scoped page, pushes `canonicalUrl`'s URL with `{ remount: false }`; elsewhere, does nothing more;
- passes the scope and the connections to `railHref`;
- renders the picker in the top bar's `start`.

`ScopePicker.svelte`:
- **Trigger:** a button showing "All repositories" or the scoped repository's label, with the chevron. While narrowed it takes `--selection` and `--action-hover`, with an `--action` border. It has `aria-haspopup="dialog"`, `aria-expanded` and `aria-controls`.
- **Popover:** `role="dialog"` named "Repository scope", headed "Show work from". Then the options: All repositories, then each connection with its mark (a filled `--ink` circle for GitHub, a filled `--blue-mark` square for Azure DevOps), its label and, in a visually hidden span, " · GitHub" or " · Azure DevOps". The current option has `aria-current="true"` and the check icon. A connection whose `state` is `needs_auth` adds a "Reconnect" link to `/settings`; one being `removing` adds "Removing" in `--muted`. Last, a rule and a "Connect a repository" link to `/settings`, with the plus icon. While `connections` is `null`, only All and Connect a repository show.
- **Behaviour:** opening focuses the current option; ArrowDown and ArrowUp move between options, wrapping; Escape, or a click outside, closes it and focuses the trigger; choosing calls `onChoose`, closes it and focuses the trigger.

`Workbench.svelte`, through `useShell()`:
- with no connection in the path, it selects the connection whose `repoId` is the scope, before falling back to the first one;
- while a scope is set, it hides the repository tabs (`nav[aria-label="Repositories"]`) and its context reads "<scopeName> only".

- [ ] **Step 1: Write the failing tests.**
  - `scope.test.ts`: the four `resolveScope` rules, including a remembered repository that's no longer connected (`null`, not `unknown`), an unknown `?repo=` (`unknown: true`), and rule 2 with an encoded connection, `/connections/b%3A1/issues`. `canonicalUrl` adds, replaces and removes `repo` on `/statistics?repo=x`, removes it from `/connections/a/issues?state=open&repo=x`, and returns `null` when nothing changes. `repositoryLabel` covers the three cases.
  - `ScopePicker.test.ts`:
    - "lists All, each connection with its mark and label, and Connect a repository";
    - "marks the current scope" (`aria-current`, the trigger's label and its narrowed look);
    - "chooses a repository, or All" (`onChoose` with the ID, or `null`; the popover closes, and the trigger has focus);
    - "moves with the arrow keys, and closes on Escape or a click outside";
    - "offers Reconnect for a connection that needs authorization, and shows Removing";
    - "offers only All and Connect a repository while connections are unknown".
  - `AppShell.test.ts`, with connections `a` (repository `ra`, `contoso/catalog-api`) and `b:1` (`rb`, `contoso/web-portal`):
    - "narrows to ?repo= and remembers it": `/statistics?repo=rb` shows `contoso/web-portal` on the trigger, `factory.scope` becomes `rb`, and the rail's Runs link is `/active-sessions?repo=rb`;
    - "falls back to All for an unknown ?repo=, with a notice": `/statistics?repo=nope` shows the notice, the URL becomes `/statistics`, and `factory.scope` is removed;
    - "applies the remembered scope to a link without ?repo=": with `factory.scope` set to `rb`, `/statistics` becomes `/statistics?repo=rb`;
    - "drops a remembered repository that's gone, silently": with `factory.scope` set to `gone`, there's no notice, and the scope is All;
    - "moves the workbench when the scope changes, keeping its view": at `/connections/a/pull-requests?state=closed`, choosing `contoso/web-portal` goes to `/connections/b%3A1/pull-requests?state=closed`;
    - "follows a workbench path into another repository while narrowed": with `factory.scope` set to `ra`, `/connections/b%3A1/issues?state=open` shows `contoso/web-portal` on the trigger, and remembers `rb`;
    - "restores the scope with Back": at `/statistics?repo=ra`, choosing `contoso/web-portal`, then `history.back()`, shows `contoso/catalog-api` again;
    - "stays usable signed out": with `401` from `/api/connections`, the picker offers only All and Connect a repository, and `/statistics?repo=x` shows no notice;
    - "keeps a long repository name inside 320 CSS px": at 320 × 640 with a 60-character name, `document.documentElement.scrollWidth` is at most 320.
  - `Workbench.test.ts`, "hides the repository tabs and opens the scoped repository": mounted with `shellContext({ scope: 'rb', scopeName: 'web-portal' })` at `/`, it reads `rb`'s connection's issues, shows no `nav[aria-label="Repositories"]`, and its context reads "web-portal only".

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell src/web/AppShell.test.ts src/web/Workbench.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** `scope.ts`, the picker, the shell's scope, and the workbench's use of it.

- [ ] **Step 4: Run the checks and the UI suite**

Run: `npm run check && npx vitest run --config vitest.ui.config.ts`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): narrow the portal with one repository scope picker`

### Task 6: Narrow Active Sessions and Statistics to the scope

**Files:**
- Modify: `src/web/ActiveSessions.svelte` (`repository` at :27, `effectiveRepository` at :40, `updateFilters` at :66, the Repository filter at :146–154), `src/web/Statistics.svelte`, `src/web/shell/scope.ts`
- Test: `src/web/ActiveSessions.test.ts`, `src/web/Statistics.test.ts`, `src/web/shell/scope.test.ts`, `src/web/AppShell.test.ts`

**Interfaces:**
- Consumes: Task 5's `useShell().scope`, `scopeName` and `setScope`, and `ShellPorts.locationChanged`.

Active Sessions:
- The Repository `<select>` and the `repository` state go. The page narrows to `shell.scope` when `results.repositories` lists it.
- A scope that the results don't list shows "No active sessions in this repository scope.", which Task 7 refines for an unchecked repository.
- `updateFilters` sets or deletes only `status`, keeps every other query parameter, then calls `shell.locationChanged()`.
- Narrowed, the context reads "<scopeName> only". When sessions in other repositories need attention (`isAttention`), a `<p class="notice">` says "1 more needs you in other repositories." or "<n> more need you in other repositories.", followed by a `quiet-action` button, "Show all repositories", that calls `shell.setScope(null)`.

Statistics, narrowed to a repository that `stats.repositories` lists:
- the figures (Active tasks, Completed, Stopped, Failed, Draft PRs) and the measured-credits line come from that repository's row;
- the repository table, the weekly table, the week range and Team runs are hidden, and a note says "Weekly outcomes and team runs aren't split by repository, so they show under All repositories.";
- the context reads "<scopeName> only".
Narrowed to a repository it doesn't list, it shows "No statistics for this repository scope." instead.

`scope.ts`: on `/active-sessions`, `requestedScope` falls back to `?repository=`, and `canonicalUrl` removes `repository`.

- [ ] **Step 1: Write the failing tests.**
  - `ActiveSessions.test.ts`:
    - rework "shows scoped attention and keeps last-good sessions only for transient failures" to mount with `shellContext({ scope: 'r1', scopeName: 'Factory' })` at `/active-sessions`, in place of `?repository=r1`;
    - in "recovers from invalid filters…", drop the Repository select steps, and keep the status steps;
    - add "points to work that needs you elsewhere": narrowed to `r1`, with one `needs_recovery` session in `r2`, the notice reads "1 more needs you in other repositories.", and "Show all repositories" calls `setScope(null)`;
    - add "keeps the scope when the status filter changes": at `/active-sessions?repo=r1`, choosing a status leaves `repo=r1` in `location.search` and calls `locationChanged`;
    - add "has no Repository filter": `page.getByLabelText('Repository')` doesn't exist.
  - `Statistics.test.ts`, "narrows the figures to the scoped repository": with two repository rows and `shellContext({ scope: 'r-catalog', scopeName: 'catalog-api' })`, the figures are that row's; the weekly table and Team runs are absent, and the note is present. With a scope the rows don't list, the page shows "No statistics for this repository scope."
  - `scope.test.ts`: `/active-sessions?repository=rb` requests `rb`, and its canonical URL is `/active-sessions?repo=rb`.
  - `AppShell.test.ts`: `/active-sessions?repository=rb` becomes `/active-sessions?repo=rb`, with the picker narrowed.

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/ActiveSessions.test.ts src/web/Statistics.test.ts src/web/shell/scope.test.ts src/web/AppShell.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** the narrowing.

- [ ] **Step 4: Run the checks and the UI suite**

Run: `npm run check && npx vitest run --config vitest.ui.config.ts`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): narrow Active Sessions and Statistics to the scope`

### Task 7: Access checks in the portal

**Files:**
- Create: `src/web/shell/access.ts`, `src/web/shell/access.test.ts`, `src/web/shell/Coverage.svelte`, `src/web/shell/Coverage.test.ts`
- Modify: `src/web/shell/context.ts`, `src/web/AppShell.svelte`, `src/web/shell/ScopePicker.svelte`, `src/web/report-read.svelte.ts`, `src/web/ReportFrame.svelte`, `src/web/ActiveSessions.svelte`, `src/web/Statistics.svelte`
- Test: `src/web/AppShell.test.ts`, `src/web/shell/ScopePicker.test.ts`, `src/web/ActiveSessions.test.ts`, `src/web/Statistics.test.ts`

**Interfaces:**
- Consumes: Task 2's `POST /api/access-checks`, and Task 1's `unchecked`.
- Produces:

```ts
// access.ts
export const accessCheckInterval = 600_000;
export function requestAccessCheck(connectionId: string | null, signal: AbortSignal): Promise<ApiDto<'connections'>>;
export function startAccessChecks(run: () => Promise<void>, interval?: number): () => void;   // returns stop
```

  - `requestAccessCheck` reads `/api/auth/csrf`, then posts to `/api/access-checks` through `readPortal`, with `X-CSRF-Token`, `Content-Type: application/json` and the body `{ connectionId }`, or `{}`.
  - `startAccessChecks` runs `run` at once, then every `interval` ms, but never while the previous run is pending.
- `ShellPorts` gains `readonly accessVersion: number`, which starts at 0 and increases whenever a check changes any connection's `access`, and `checkAccess(connectionId: string): Promise<void>`, which checks one connection, resolves once the shell holds the answer, and never rejects. Standalone: `0`, and a resolved no-op.
- `ScopePicker` gains `{ checking: ReadonlySet<string>; onCheckAccess: (connectionId: string) => void }`.
- `Coverage.svelte`: `{ unchecked: readonly { id: string; connectionId: string; name: string }[]; checked: number; onChecked: () => void }`, where `checked` is the number of repositories the read covered.

`AppShell.svelte`:
- once `/api/connections` has answered successfully, starts the checks with `requestAccessCheck(null)`, applying each answer. A `401` stops them; any other failure leaves everything as it was. Stops them on unmount;
- applying an answer increases `accessVersion` when any connection's `access` differs from the one held, then holds the new items;
- `checkAccess(id)` adds `id` to `checking`, runs `requestAccessCheck(id)`, applies the answer, and removes `id` when it settles;
- passes `checking` and `checkAccess` to the picker. The picker offers a "Check access" button, named "Check access to <label>", beside a connection whose `access` is `unchecked`; while it's being checked, the button reads "Checking…" and is disabled. The button has the neutral outline.

`Coverage.svelte`, through `useShell()`:
- **Narrowed to an unchecked repository:** a `.state-panel` headed "Access to <name> needs a check", with "Software Factory checks access about every 10 minutes while the portal is open. Check it now to see this repository here." and a "Check access" button.
- **All repositories, with some unchecked:** a `<div class="notice">` saying "Showing <checked> of <checked + unchecked> repositories.", then one line per unchecked repository: "<name>: access needs a check", and a "Check access" button named "Check access to <name>".
- **Otherwise:** nothing.
- **A check:** the button reads "Checking…" and is disabled; `shell.checkAccess(connectionId)`, then `onChecked()`. If the repository is still listed after that, its line reads "<name>: access couldn't be confirmed. Try again, or reconnect it in Settings.", with a link to `/settings`.

Pages:
- Active Sessions and Statistics render `Coverage` with their read's `unchecked`, and `onChecked` refreshes the read. Under All with something unchecked, the context reads "<checked> of <total> repositories".
- Narrowed to an unchecked repository, `Coverage`'s panel replaces Task 6's "No active sessions in this repository scope." and "No statistics for this repository scope.".
- `readReport` refreshes whenever `useShell().accessVersion` changes after mount.
- With unchecked repositories now dropping out alone, the summary's `ACCESS_UNVERIFIED` notice reads "Repository access could not be verified. Check access from the repository picker.", and `ReportFrame` drops its "Open Repositories" link.

- [ ] **Step 1: Write the failing tests.**
  - `access.test.ts`: `requestAccessCheck(null, …)` posts `{}` with the CSRF token, and `requestAccessCheck('c', …)` posts `{ connectionId: 'c' }`, each answering the connections. With fake timers, `startAccessChecks` runs at 0 and at 600,000 ms, doesn't start a run while one is pending, and runs no more after stop.
  - `Coverage.test.ts`: "Showing 2 of 3 repositories." with one line and button for the unchecked one; Check access calls `checkAccess` with its connection ID, shows "Checking…", then calls `onChecked`; it shows the couldn't-confirm line when the repository is still listed afterwards; the panel shows when the scope is an unchecked repository; nothing renders when `unchecked` is empty.
  - `ScopePicker.test.ts`: "Check access to contoso/catalog-api" calls `onCheckAccess('a')`, and reads "Checking…" while `checking` holds `a`.
  - `AppShell.test.ts`:
    - "checks access on load and every 10 minutes": with fake `setInterval`, the first check posts `{}` once connections have answered, and another follows after 600,000 ms;
    - "refreshes Active Sessions when a check changes access": a check that turns `ra` from `unchecked` to `checked` makes Active Sessions read `/api/active-sessions` again;
    - "stops checking when signed out": after a `401` from a check, advancing 600,000 ms posts nothing more;
    - "leaves everything as it was after a failed check": after a `503` from a check, the picker still shows its connections.
  - `ActiveSessions.test.ts` and `Statistics.test.ts`: a read with one unchecked repository says "2 of 3 repositories" in its context and shows `Coverage`; narrowed to that repository, the panel shows in place of the empty state. Update the two expectations of "Open Repositories and run Sync".

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell src/web/AppShell.test.ts src/web/ActiveSessions.test.ts src/web/Statistics.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** the checks, `Coverage`, and their use.

- [ ] **Step 4: Run the checks and the UI suite**

Run: `npm run check && npx vitest run --config vitest.ui.config.ts`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): check repository access while the portal is open`

### Task 8: Freshness in the top bar

**Files:**
- Create: `src/web/shell/freshness.ts`, `src/web/shell/freshness.test.ts`, `src/web/shell/Freshness.svelte`
- Modify: `src/web/shell/context.ts`, `src/web/AppShell.svelte`, `src/web/report-read.svelte.ts`, `src/web/Workbench.svelte`
- Test: `src/web/AppShell.test.ts`, `src/web/Workbench.test.ts`

**Interfaces:**
- Produces:

```ts
export type Freshness =
  | { kind: 'read' | 'synced'; at: string }
  | { kind: 'stale'; since: string }
  | { kind: 'unavailable' };
export function freshnessLabel(freshness: Freshness, now: number): { lead: string; time: string | null; iso: string | null };
```

- `ShellPorts` gains `reportFreshness(freshness: Freshness | null): void`. Standalone: a no-op.
- `Freshness.svelte`: `{ freshness: Freshness | null }`.

`freshnessLabel`:

| Input | `lead` | `time` |
| --- | --- | --- |
| `read`, on the local day of `now` | "Read at" | "12:52" |
| `synced`, on the local day of `now` | "Synced at" | "12:49" |
| `read` or `synced`, another day | "Read" or "Synced" | "Nov 28, 12:52" |
| `stale` | "Stale since" | "12:52", or "Nov 28, 12:52" on another day |
| `unavailable` | "Unavailable" | `null` |
| a time that isn't valid | "Read", "Synced" or "Stale" | `null` |

The same local day uses `new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })`; another day adds `month: 'short', day: 'numeric'`. `iso` is the valid time as `toISOString()`, or `null`.

`Freshness.svelte` renders nothing for `null`. Otherwise a `<p class="freshness">` holds a 8px mark (filled `--slate-mark` for read and synced, outlined `--slate-mark` for stale, filled `--red-mark` for unavailable), the lead and, when there's a time, `<time datetime={iso} title="YYYY-MM-DD HH:MM:SS UTC">`. It has no live region: routine freshness isn't announced.

Reports:
- **`readReport`:** a successful read reports `{ kind: 'read', at: checkedAt }`. A failed refresh that keeps data reports `{ kind: 'stale', since }`, the last good `checkedAt`; a failure without data, or cleared access, reports `{ kind: 'unavailable' }`. Unmounting reports `null`.
- **Workbench,** from an `$effect`: on its runs view, `null`; with a snapshot that has `fetchedAt`, `stale` since it when the snapshot is stale, otherwise `synced` at it; an unavailable snapshot, or no snapshot with a list `alert`, gives `unavailable`; otherwise `null`. Its cleanup reports `null`.
- **AppShell** shows the reported value in the top bar's `end`.

- [ ] **Step 1: Write the failing tests.**
  - `freshness.test.ts`: each row of the table, with `now` fixed and times matched by `/^\d{2}:\d{2}$/` or `/^[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}$/`, so the test passes in any time zone.
  - `AppShell.test.ts`: after Active Sessions reads, the top bar shows "Read at" and a `time` whose `title` ends in " UTC"; after a failed Refresh, "Stale since"; on Settings, no freshness.
  - `Workbench.test.ts`, with `shellContext({ reportFreshness })`: a current snapshot reports `{ kind: 'synced', at: builtAt }`, a stale one `{ kind: 'stale', since: builtAt }`, a failed first read `{ kind: 'unavailable' }`, and the runs view `null`.

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/freshness.test.ts src/web/AppShell.test.ts src/web/Workbench.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** the label, the component and the reports.

- [ ] **Step 4: Run the checks and the UI suite**

Run: `npm run check && npx vitest run --config vitest.ui.config.ts`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): show the page's freshness in the top bar`

### Task 9: The command palette

**Files:**
- Create: `src/web/shell/commands.ts`, `src/web/shell/commands.test.ts`, `src/web/shell/CommandPalette.svelte`, `src/web/shell/CommandPalette.test.ts`
- Modify: `src/web/AppShell.svelte`, `src/web/AppShell.e2e.test.ts`
- Test: `src/web/AppShell.test.ts`

**Interfaces:**
- Consumes: Task 3's `railEntries` and hrefs; Task 5's `Connection`, `repositoryLabel` and `setScope`; Task 7's `checkAccess`.
- Produces:

```ts
export type CommandAction =
  | { kind: 'navigate'; href: string }
  | { kind: 'scope'; repoId: string | null }
  | { kind: 'check-access'; connectionId: string };
export interface Command {
  id: string; group: 'Pages' | 'Repositories' | 'Actions'; label: string; detail: string | null; keywords: string; action: CommandAction;
}
export function buildCommands(input: {
  hrefs: Record<RailId, string>; connections: readonly Connection[] | null; scope: string | null;
}): Command[];
export function matchCommands(commands: readonly Command[], query: string): Command[];
```

- `CommandPalette.svelte`: `{ open: boolean ($bindable); commands: readonly Command[]; onRun: (command: Command) => void }`.

`buildCommands`, in this order:
- **Pages:** one per rail entry, as `page:<id>`, navigating to its href. Keywords: Runs "active sessions", Insights "statistics", Settings "setup connections copilot account".
- **Repositories:** "All repositories" (`scope:all`, scope `null`), then each connection as `scope:<id>`, labelled by `repositoryLabel`, with its `name` as keywords. The current one has the detail "Current".
- **Actions:** "Check access to <label>" for each connection whose `access` is `unchecked` (`check:<id>`), then "Connect a repository" (`connect`, navigating to `/settings`).

`matchCommands`: a blank query keeps every command, in order. Otherwise every whitespace-separated term must appear, ignoring case, in the label or the keywords. A label that starts with the whole query ranks first, then a label with a word starting with the first term, then the rest; ties keep their order.

`CommandPalette.svelte`:
- A `<dialog>` opened with `showModal()` while `open` is true. Escape, or the dialog's cancel, sets `open` to false, and focus returns to what had it.
- An input labelled "Go to a page or repository", with `role="combobox"`, `aria-expanded="true"`, `aria-controls` naming the listbox, `aria-autocomplete="list"` and `aria-activedescendant` naming the active option.
- A `role="listbox"` holding one `role="group"` per command group, labelled by the group's name, of `role="option"` items. The active one has `aria-selected="true"` and the `--selection` fill.
- ArrowDown and ArrowUp move the active option, wrapping. Enter, or a click, runs it and closes the palette. A polite status reads "<n> results", "1 result" or "No results". Opening starts with an empty query and the first option active.

`AppShell.svelte`:
- puts a search button in the top bar's `start`, after the picker: the search icon, "Go to a page or repository…" (ellipsized when narrow, so it stays in the button's name) and `<kbd>Ctrl K</kbd>`, with `aria-haspopup="dialog"` and `aria-keyshortcuts="Control+K Meta+K"`;
- opens or closes the palette on Ctrl+K or Meta+K without Alt, wherever focus is, calling `preventDefault()`; Task 10 moves this into `keys.ts`;
- runs a command: `navigate` goes to its href, `scope` calls `setScope`, and `check-access` calls `checkAccess`.

- [ ] **Step 1: Write the failing tests.**
  - `commands.test.ts`: the order and IDs; "Current" on the scoped repository; Check access only for unchecked connections; matching, where "ins" finds Insights first, "web portal" finds `contoso/web-portal`, "statistics" finds Insights through its keywords, and "zzz" finds nothing.
  - `CommandPalette.test.ts`: opening focuses the input and lists every command under its group; typing filters, and announces "1 result"; ArrowDown then Enter runs the second command; clicking an option runs it; Escape closes the palette; the input's `aria-activedescendant` names the selected option.
  - `AppShell.test.ts`: Ctrl+K opens the palette, and again closes it; choosing "Insights" goes to `/statistics`; choosing `contoso/web-portal` narrows the scope; the search button opens the palette.
  - `AppShell.e2e.test.ts`: Control+K, typing "ins" and Enter go to `/statistics`.

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/commands.test.ts src/web/shell/CommandPalette.test.ts src/web/AppShell.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** the commands, the palette, the search button and Ctrl K.

- [ ] **Step 4: Run the checks and the UI suite**

Run: `npm run check && npx vitest run --config vitest.ui.config.ts`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): add the command palette on Ctrl K`

### Task 10: Global keys, the shortcuts list, and turning single keys off

**Files:**
- Create: `src/web/shell/keys.ts`, `src/web/shell/keys.test.ts`, `src/web/shell/preferences.svelte.ts`, `src/web/shell/preferences.test.ts`, `src/web/shell/ShortcutsDialog.svelte`, `src/web/shell/ShortcutsDialog.test.ts`, `src/web/shell/ShortcutSetting.svelte`, `src/web/shell/ShortcutSetting.test.ts`
- Modify: `src/web/AppShell.svelte`, `src/web/shell/commands.ts`, `src/web/shell/ScopePicker.svelte`, `src/web/settings/Management.svelte`
- Test: `src/web/AppShell.test.ts`, `src/web/shell/commands.test.ts`, `src/web/shell/ScopePicker.test.ts`, `src/web/settings/Management.test.ts`

**Interfaces:**
- Produces:

```ts
// preferences.svelte.ts
export type ShortcutMode = 'on' | 'modifier' | 'off';
export const shortcutStorageKey = 'factory.shortcuts';
export const shortcuts: { readonly mode: ShortcutMode; set(mode: ShortcutMode): void };

// keys.ts
export type KeyIntent = { kind: 'palette' } | { kind: 'scope' } | { kind: 'shortcuts' } | { kind: 'go'; rail: RailId };
export interface KeyInput {
  key: string; code: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; repeat: boolean;
  target: EventTarget | null;
}
export const sequenceTimeout = 1500;
export function createKeyReader(mode: () => ShortcutMode, now?: () => number): (input: KeyInput) => KeyIntent | null;
export function shortcutLabel(key: '/' | 'R' | 'G' | '?', mode: ShortcutMode): string | null;
```

- `CommandAction` gains `{ kind: 'shortcuts' }`, and `buildCommands` ends Actions with "Keyboard shortcuts".
- `ScopePicker` gains `shortcut: string | null`, shown beside "Show work from" when it isn't `null`.
- `ShortcutsDialog.svelte`: `{ open: boolean ($bindable) }`. `ShortcutSetting.svelte` takes no props.

`shortcuts` starts from `localStorage`, reading anything else as `on`, and `set` writes the value back. `shortcutLabel` gives the key, such as "R", when `on`; "Alt R" when `modifier`; and `null` when `off`.

`createKeyReader`, in order:
1. A `repeat` is ignored.
2. Ctrl+K or Meta+K, without Alt, is `palette`, whatever the mode or the target.
3. A target that's an `input`, a `textarea`, a `select` or editable (`isContentEditable`), or that sits inside an open `dialog` or a `[role="dialog"]`, is ignored.
4. In `off` mode, nothing else counts. In `on` mode, a key counts only with Ctrl, Meta and Alt all up; in `modifier` mode, only with Alt down and Ctrl and Meta up. Shift doesn't matter.
5. Keys are read by `code` (`KeyG`, `KeyR`, `KeyO`, `KeyI`, `KeyP`, `KeyN`, and `Slash`), so Alt's changes to `key` don't matter. `?` is `Slash` with Shift, or `key === '?'`.
6. While a G pressed within `sequenceTimeout` ms is pending, O, R, I, P and N go to Overview, Runs, Issues, Pull requests and Insights. Any other key ends the sequence and is read on its own.
7. G starts a sequence. `/` is `palette`, R is `scope` and `?` is `shortcuts`; any other key is ignored.

`AppShell.svelte`: one window `keydown` handler reads each event, replacing Task 9's Ctrl K check. An intent calls `preventDefault()`, then `palette` toggles the palette, `scope` opens the picker, `shortcuts` opens the dialog, and `go` goes to that rail entry's href. The picker gets `shortcutLabel('R', shortcuts.mode)`.

`ShortcutsDialog.svelte`: a `<dialog>` headed "Keyboard shortcuts", with a Close button, listing:
- "Open the command palette", Ctrl K;
- "Search pages and repositories", `/`; "Choose repositories", R; "Go to Overview, Runs, Issues, Pull requests or Insights", G then O, R, I, P or N; "Show these shortcuts", `?`. In `modifier` mode each key reads with Alt, such as "Alt G then Alt O, R, I, P or N". In `off` mode these four give way to "Single-key shortcuts are off.";
- under "In lists": "Move between rows", J and K; "Open the row", Enter; "Open an issue in place", Space; "Close it", Esc;
- then "Change single-key shortcuts in Settings.", linking to `/settings`.

`ShortcutSetting.svelte`: a `<fieldset>` with the legend "Keyboard shortcuts", the hint "Single-key shortcuts help keyboard users, but speech input can trigger them by accident.", and three radios bound to `shortcuts`:
- "On: press /, R, G and ? on their own";
- "Require Alt: hold Alt with each of them";
- "Off: only Ctrl K, and the keys inside lists, work".

`Management.svelte` renders it in its own `.group`, with `id="keyboard-shortcuts"`, last in the section and outside the sign-in branches, so it shows signed in or out.

- [ ] **Step 1: Write the failing tests.**
  - `keys.test.ts`, a table over the three modes: `/`, R, `?`, and G then each of O, R, I, P and N; a G sequence that times out at 1,500 ms; Ctrl+K and Meta+K from an `input`; letters typed in an `input`, a `textarea`, a `select`, a `contenteditable` element and an open `dialog`, all ignored; `repeat` ignored; Alt+R in `on` mode ignored, and in `modifier` mode `scope`. `shortcutLabel` for each mode.
  - `preferences.test.ts`: it defaults to `on`, reads a stored `off`, reads `bogus` as `on`, and `set('modifier')` writes `factory.shortcuts`.
  - `ShortcutsDialog.test.ts`: the rows in each mode, and the Settings link.
  - `ShortcutSetting.test.ts`: choosing Off sets `shortcuts.mode` and `localStorage`.
  - `Management.test.ts`: the "Keyboard shortcuts" group shows signed out.
  - `commands.test.ts` and `ScopePicker.test.ts`: the new command, and the hint.
  - `AppShell.test.ts`: "R opens the scope picker", "G then I goes to Issues", "? lists the shortcuts", "typing in the palette doesn't navigate", "turning single keys off still leaves Ctrl K" and "requiring Alt ignores R alone".

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell src/web/AppShell.test.ts src/web/settings`
Expected: FAIL.

- [ ] **Step 3: Implement** the reader, the preference, the dialog, the setting, and the shell's handler.

- [ ] **Step 4: Run the checks and the UI suite**

Run: `npm run check && npx vitest run --config vitest.ui.config.ts`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): add the global keys and a way to turn single keys off`

### Task 11: Keys in today's lists

**Files:**
- Modify: `src/web/shell/keys.ts` (adds `listKeys`), `src/web/Workbench.svelte` (the records list at :323, the PR title link at :329, the issue title button at :339), `src/web/ActiveSessions.svelte` (the lists at :173, View task at :188, the run link at :190), `src/web/runs/ActiveRuns.svelte` (the list at :54, the title button at :59)
- Test: `src/web/shell/keys.test.ts`, `src/web/Workbench.test.ts`, `src/web/ActiveSessions.test.ts`, `src/web/runs/ActiveRuns.test.ts`

**Interfaces:**
- Produces: `export function listKeys(node: HTMLElement): { destroy(): void }`, a Svelte action for a `ul` or `ol`.
- Consumes: `data-row-primary`, which marks each row's primary control: the issue's title button and the PR's title link in the workbench; View task, or the View run or Review plan link, in Active Sessions; the run's title button in Active runs.

`listKeys` listens for `keydown` on the list:
- J moves focus to the next row's `[data-row-primary]`, and K to the previous one. Rows are the list's own `li` children. From outside a row, J goes to the first and K to the last; at either end, focus stays.
- Escape, from a row holding an `[aria-expanded="true"]` control, clicks that control and focuses it.
- A key with Ctrl, Meta or Alt, or typed into an `input`, a `textarea`, a `select` or an editable element, is left alone. Each handled key calls `preventDefault()`.

- [ ] **Step 1: Write the failing tests.**
  - `keys.test.ts`, on a list of three rows: J and K move focus, stopping at the ends; from the list itself, J focuses the first row and K the last; Escape collapses an expanded row and focuses its control; J typed in an input inside a row, and Alt+J, do nothing.
  - `Workbench.test.ts`, "moves through issues with J and K, and Esc closes the open one": focus the first issue's title, press J and the second has focus; press Space and it opens; press Escape and it closes, with focus on its title.
  - `ActiveSessions.test.ts` and `ActiveRuns.test.ts`: J moves focus from the first row's primary control to the second's.

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/keys.test.ts src/web/Workbench.test.ts src/web/ActiveSessions.test.ts src/web/runs/ActiveRuns.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** `listKeys`, and apply it with the markers.

- [ ] **Step 4: Run the checks and the UI suite**

Run: `npm run check && npx vitest run --config vitest.ui.config.ts`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): move through lists with J and K`

### Task 12: The account menu, and the rail foot's summary

**Files:**
- Create: `src/web/shell/AccountMenu.svelte`, `src/web/shell/AccountMenu.test.ts`
- Modify: `src/web/AppShell.svelte`, `src/web/shell/Rail.svelte`
- Test: `src/web/AppShell.test.ts`

**Interfaces:**
- Produces:
  - `AccountMenu.svelte`: `{ me: ApiDto<'me'> | null; copilot: ApiDto<'copilotAccounts'> | null; onSignOut: () => void }`;
  - `Rail` gains `summary: string | null`, shown in the foot under the provenance.

`AccountMenu.svelte`:
- **Signed in:** a 28px button with the person's initials: the first letters of the first two words of `displayName`, or the first two letters of a single word, uppercase. It's named "Account: <displayName>", with `aria-expanded` and `aria-controls`.
- **Its panel:** "Signed in as <displayName>"; then "Copilot: <label>" for the default account, else the first account, or "Copilot: not linked" when there's none, and no Copilot line when `copilot` is `null`; then a "Settings" link to `/settings` and a "Sign out" button that calls `onSignOut`. Opening focuses the first link; Escape, or a click outside, closes it and focuses the button.
- **Signed out:** a "Sign in" link to `/settings`, with the neutral outline.

`AppShell.svelte`:
- reads `/api/me` (a `401` means signed out) and `/api/copilot/accounts` once on mount, and renders the menu last in the top bar's `end`;
- signing out reads `/api/auth/csrf`, posts `/api/auth/logout` with the token, then clears the person, the connections and the Copilot accounts, stops the access checks, and goes to `/settings`. A failure shows "Sign out didn't go through. Try again." in a `<p class="notice" role="alert">` above the page;
- the summary reads "1 repository" or "<n> repositories" from the connections, then " · 1 Copilot account" or " · <n> Copilot accounts" when the accounts read succeeded. It's `null` while the connections are unknown.

- [ ] **Step 1: Write the failing tests.**
  - `AccountMenu.test.ts`: the initials for "Test User" (TU) and "me" (ME); the Copilot line from the default account, the first account, none, and a failed read; Sign out calls `onSignOut`; signed out shows only "Sign in"; Escape closes the panel and focuses the button.
  - `AppShell.test.ts`:
    - "summarises the connections and Copilot accounts": with three connections and one account, the rail foot reads "3 repositories · 1 Copilot account"; without the accounts read, "3 repositories"; signed out, no summary;
    - "signs out and goes to Settings": Sign out posts `/api/auth/logout` with `X-CSRF-Token`, and Settings shows;
    - "says when signing out fails": a `503` from the logout shows the alert.

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/AccountMenu.test.ts src/web/AppShell.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** the menu, the reads and the summary.

- [ ] **Step 4: Run the checks and the UI suite**

Run: `npm run check && npx vitest run --config vitest.ui.config.ts`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): add the account menu and the rail foot's summary`

### Task 13: Verify step 2

**Files:** none, unless a check fails.

- [ ] **Step 1: Run the gates**

Run: `npm run check && npm test && npx vitest run --config vitest.ui.config.ts && npm run coverage && npm run build`
Expected: exit 0, and both coverage summaries at or above 95% for lines, statements, branches and functions.

- [ ] **Step 2: Check the budgets**

Run (Git Bash): `for f in dist/web/assets/*.css dist/web/assets/*.js; do printf '%7d %s\n' "$(gzip -c "$f" | wc -c)" "$f"; done`
Expected: the CSS is at most 10,240 bytes and the entry script at most 81,920. If the entry is over, load `CommandPalette` and `ShortcutsDialog` with a dynamic `import()` on first open, and measure again.

- [ ] **Step 3: Run the browser test on port 3102**

Start `npm start` with `PORT=3102` in the background, run `npm run test:browser` with `FACTORY_SMOKE_URL=http://127.0.0.1:3102`, then stop the server by its PID. If the test times out while the machine is busy, run it once more before treating it as a failure.
Expected: PASS.

- [ ] **Step 4: Look at the result.**
  - Write a throwaway Playwright script inside the worktree that serves `dist/web` and stubs `/api/*` with three connections (one unchecked), sessions, statistics, a signed-in person and one Copilot account.
  - Capture at 1080 × 720 and 1440 × 900: Issues narrowed to one repository; Active Sessions under All, with the coverage notice; Statistics; Settings; the scope picker open; the palette open. Capture the rail open at 700 px wide, and Active Sessions at 320 px wide.
  - Check them against the spec: the 208px rail, the 44px top bar, the current entry's fill and rule, no amber, and no sideways scroll.
  - Fix what that first look shows, recapture once, and delete the script.

- [ ] **Step 5: Commit any fixes,** with a message that names what changed.

## After the build: rebasing onto step 1

Once step 1 is on origin, this branch rebases onto `origin/feat/control-room-1-identity`. Keep this shell, and step 1's later changes:
- **The rail foot:** step 1 renders the build time with its `When` component, in the provenance that now lives in `Rail.svelte`;
- **`ReportFrame`:** step 1's `When` for "Last read", inside this branch's `PageHeader` actions;
- **Statistics:** step 1's repository names, with this branch's narrowing;
- **`schemas.ts` and `task-reads.ts`:** both step 1's `name` on the statistics rows and this branch's `unchecked`;
- **Status chips:** step 1's `StatusChip` wherever it replaced a chip this branch also touched;
- **`freshness.ts`:** its UTC title comes from step 1's `exactUtc`.

Then rerun Task 13's gates and browser test.
