# Secure Routes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every route says who may call it and is checked before its body is read, and
the browser gets the headers the threat model asks for.

**Architecture:** One small module, `access.ts`, checks a route's access level in
Fastify's `onRequest` step, before the body arrives. The route builder and the few
routes added directly both use it, and the server won't start with a route that has
no level. A second module sets the security headers, and a third refuses requests
for another host name.

**Tech Stack:** TypeScript, Fastify 5, typebox, Vitest, Playwright.

**Spec:** [Routes that are secure by default](../specs/2026-12-24-route-access-design.md)

## Global Constraints

- Run everything on Node 24.22.3. No new packages.
- Nothing changes for a signed-in owner. An anonymous caller gets 401 where it
  sometimes got 400.
- `owner` means "signed in", as today. The eleven handlers that also call
  `assertOwner` keep doing so.
- Access levels are exactly `public`, `session` and `owner`.
- The three headers on every response: `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer` and `Cross-Origin-Opener-Policy: same-origin`.
- Files stay under their limits in the architecture test. Coverage stays above 95%.
- Two pull requests, in this order, each from an up-to-date `main`. The second one
  removes the spec and this plan.

## Review Focus

1. **A large or broken upload from someone who isn't signed in.** They get 401, and
   the server never keeps or parses the body. (Task 1)
2. **A route added directly that names a level but never checks it.** The test for
   every route calls it as a stranger and fails. (Task 4)
3. **A session that ends while a stream is open.** The stream still closes. (Task 3)
4. **A proxy that adds a port or changes the case of the host name.** The request is
   still answered. (Task 6)
5. **An update of SvelteKit or Mermaid that adds an inline script or a new kind of
   request.** An E2E test fails and names what was blocked. (Task 7)

---

## Pull request 1: `agents/route-access`

### Task 1: An access level that the route builder checks

**Files:**
- Create: `src/server/core/http/access.ts` and `access.test.ts`
- Modify: `src/server/core/http/route-builder.ts` and its test

**Interfaces:**
- Consumes: `HttpSessionGuards` and `AuthenticatedSession` from `guards.ts`
- Produces:

```ts
export type RouteAccess = 'public' | 'session' | 'owner';

/** What a handler learns about its caller. */
export type RouteCaller<A extends RouteAccess> =
  A extends 'owner' ? AuthenticatedSession : A extends 'session' ? { readonly sessionId: string } : undefined;

/** Route options that record the level and check it. For a route added directly, spread them into its options. */
export function routeAccess<A extends RouteAccess>(access: A, method: RouteMethod, guards?: HttpSessionGuards): {
  readonly config: { readonly access: A }; readonly onRequest: onRequestAsyncHookHandler;
};
export function callerOf<A extends RouteAccess>(request: FastifyRequest): RouteCaller<A>;

export function createRouteRegistrar(app: FastifyInstance, guards?: HttpSessionGuards): RouteRegistrar;
// RouteParts gains `access?: A`. RouteHandler becomes (request, reply, caller: RouteCaller<A>) => MaybePromise<unknown>.
```

| Level | `GET` calls | Other methods call |
|---|---|---|
| `session` | `requireSession` | `requireCsrf` |
| `owner` | `requireRead` | `requireWrite` |

- [ ] **Step 1: Write the failing tests** in `route-builder.test.ts`:

```ts
it('refuses a stranger before reading the body', async () => {
  registrar.route('POST', '/notes', { access: 'owner', body: Note }, handler);
  const reply = await app.inject({ method: 'POST', url: '/notes', headers: json, payload: 'not json '.repeat(400_000) });
  expect(reply.statusCode).toBe(401);
  expect(reply.headers['cache-control']).toBe('no-store');
  expect(handler).not.toHaveBeenCalled();
});
```

  and one for each of these: an owner's change without a token gets 403; with one, the
  handler receives `{ requester, sessionId }`; a `session` route passes only
  `{ sessionId }`; a `public` route needs no guards and passes `undefined`; and
  registering an `owner` route without guards throws
  `GET /notes needs session guards.`
- [ ] **Step 2: Run** `npm test -- src/server/core/http`. Expected: FAIL.
- [ ] **Step 3: Implement it.** Keep the caller in a `WeakMap` keyed by the request.
  The `onRequest` step first sets `Cache-Control: no-store` and
  `X-Content-Type-Options: nosniff`, so refusals have them too. Without an `access`,
  the builder works as before, until Task 4.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: let a route say who may call it`

### Task 2: Sign-in and setup routes

These have all three levels, so they come first and alone.

**Files:**
- Modify: `src/server/slices/identity/routes.ts`, `src/server/slices/settings/routes.ts`
  and their tests

| Level | Routes |
|---|---|
| `public` | `GET /api/auth/csrf`, `GET /api/auth/github/hosts`, `GET /api/setup/status`, `POST /api/setup/pair`, `GET /api/authorization/flows` |
| `session` | `POST /api/auth/:provider/start`, `GET /auth/:provider/callback`, `POST /api/authorization/flows`, and `GET`, `DELETE` and `POST …/complete` for `/api/authorization/flows/:id` |
| `owner` | The other eight |

- [ ] **Step 1: Change the tests first.** An invalid request without a session now
  expects 401. Change an expectation only where the caller isn't signed in.
- [ ] **Step 2: Run** `npm test -- src/server/slices/identity src/server/slices/settings`.
  Expected: FAIL on those only.
- [ ] **Step 3: Convert the routes.** Two keep a check of their own:
  - Pairing still validates its anonymous session, origin and token.
  - `POST /api/auth/:provider/start` still calls `requireRead` for every intent but
    `sign_in`.

  In `settings`, register the two setup routes before the guards exist, with a
  registrar that has none.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit.** `refactor: give sign-in and setup routes an access level`

### Task 3: Every other slice

**Files:**
- Modify: `routes.ts` in `agents`, `artifacts`, `insights`, `issues`,
  `issues/brainstorming`, `jobs`, `mcp-servers`, `plugins`, `pull-requests`,
  `repo-connectors`, `repositories`, `runs` and `skills`;
  `runs/activity-stream-route.ts`; and their tests

All of these are `owner`. Each handler loses a line:

```ts
// before
registrar.route('GET', path, { params: ByIdParams }, async (request, reply) => {
  const { requester } = await guards.requireRead(request);
// after
registrar.route('GET', path, { access: 'owner', params: ByIdParams }, async (request, reply, { requester }) => {
```

- [ ] **Step 1: Convert one slice at a time**, running its tests after each. As in
  Task 2, change an expectation only where the caller isn't signed in. Commit in
  groups of related slices.
- [ ] **Step 2: Take care with these:**
  - The two screenshot routes in `issues` join the builder, which already supports
    `bodyLimit`. The preview still refuses other sites, now after the session check.
  - `runAbortableDraft` receives the requester instead of the guards.
  - The two streams keep calling `guards.requireRead` while they're open. Their tests
    for a session that ends must pass unchanged.
  - The checks with `assertOwner` stay: six in `repo-connectors`, one in `agents` and
    one in `skills`.
- [ ] **Step 3: Check that none is left.**
  `git grep -nE "guards\.require(Read|Write|Csrf|Session)\(" -- "src/server/slices/**/*.ts" ":!*.test.ts"`
  Expected: only the sign-in start and the two streams.
- [ ] **Step 4: Run** `npm run check && npm test`. Expected: PASS.

### Task 4: No route without a level

**Files:**
- Create: `src/server/core/every-route.test.ts`
- Modify: `src/server/core/http/access.ts`, `route-builder.ts` (`access` becomes
  required), `src/server/core/app.ts`, `src/server/core/telemetry/routes.ts`,
  `src/server/core/composition/portal-routes.ts`
- Docs: ADR 0023 rule 17, `docs/architecture/threat-model.md` (a row for a route that
  forgets its check), `docs/architecture/README.md`, `GLOSSARY.md` (Access level)

**Interfaces:**
- Produces:

```ts
/** Refuses to start an app that has a route without an access level. Call it before adding routes. */
export function requireRouteAccess(app: FastifyInstance): void;
/** Every route of an app, for the test that calls them all. */
export function listRoutes(app: FastifyInstance): readonly { method: string; url: string; access: RouteAccess }[];
/** The portal's guards, which refuse everyone until sign-in is configured. */
export function createPortalGuards(options?: PortalOptions): HttpSessionGuards; // portal-routes.ts
```

- [ ] **Step 1: Write the failing test.** Build the app as `main.ts` does, with
  `openManagementRuntime` and `buildApp`, `nativeSetup: true` and the public origin
  `https://factory.example`. I tried this: it lists every route.

```ts
const publicRoutes = [
  'GET /api/auth/csrf', 'GET /api/auth/github/hosts', 'GET /api/authorization/flows', 'GET /api/build',
  'GET /api/setup/status', 'GET /api/telemetry/config', 'GET /assets/*', 'GET /healthz',
  'POST /api/setup/pair', 'POST /api/telemetry/ingest',
];

it('answers strangers only on the public routes', async () => {
  const routes = listRoutes(app).filter(({ method }) => method !== 'HEAD');
  expect(routes.length).toBeGreaterThan(130);
  const isPublic = routes.filter(({ access }) => access === 'public');
  expect(isPublic.map(({ method, url }) => `${method} ${url}`).sort()).toEqual(publicRoutes);
  for (const { method, url } of routes.filter((route) => !isPublic.includes(route))) {
    const reply = await app.inject({ method, url: url.replaceAll(/:\w+/g, 'x') });
    expect(reply.statusCode, `${method} ${url}`).toBe(401);
  }
});
```

  Add two more. Every change at the `session` or `owner` level, sent with a
  well-formed session cookie and the right origin but no token, gets 403. And an app
  with `app.get('/open', …)` fails to start with
  `GET /open doesn't say who may call it. Give it an access level.`
- [ ] **Step 2: Run** `npm test -- src/server/core/every-route.test.ts`. Expected:
  FAIL, `listRoutes` isn't defined.
- [ ] **Step 3: Implement it.** `requireRouteAccess` adds an `onRoute` hook that reads
  `config.access`. It marks `/assets/*` public by name, because a plugin adds that
  route. I tried the hook: it also catches routes inside plugins, and `HEAD` routes
  share the level of their `GET`.
- [ ] **Step 4: Convert the six direct routes.** `/healthz`, `/api/build`, the telemetry
  settings and the telemetry intake are `public`, and the intake keeps
  `authorizeIngest`. The two telemetry reads are `owner` and keep `assertOwner`.
  `buildApp` creates the guards once and passes them to the portal and telemetry
  routes.
- [ ] **Step 5: Make `access` required.** `npm run check` must fail when you delete one
  from any route. Put it back.
- [ ] **Step 6: Break it on purpose.** Make `GET /api/runs` public: the test must name
  it. Undo it.
- [ ] **Step 7: Run** `npm run check && npm run coverage:server && npm run build && npm run test:browser`.
  Expected: PASS.
- [ ] **Step 8: Update the docs and commit.** `feat: refuse to start with an unprotected route`

---

## Pull request 2: `agents/security-headers`

### Task 5: Headers on every response, and a policy on every page

**Files:**
- Create: `src/server/core/http/security-headers.ts` and its test
- Modify: `src/server/core/app.ts`; and drop `nosniff` from `access.ts`, `issues/routes.ts`,
  `issues/brainstorming/routes.ts` and `repo-connectors/routes.ts`, which had their own

**Interfaces:**
- Produces:

```ts
export function addSecurityHeaders(app: FastifyInstance): void;
/** The policy for the portal's page. Inline scripts are allowed by the fingerprint they have in `html`. */
export function contentSecurityPolicy(html: string): string;
```

The policy, on one line. `<fingerprints>` is `'sha256-…'` for each script without a
`src`:

```text
default-src 'none'; script-src 'self' <fingerprints>; style-src 'self' 'unsafe-inline';
img-src 'self' data: blob: https://avatars.githubusercontent.com; font-src 'self'; connect-src 'self';
manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
```

One picture host is enough: the owner can sign in only through github.com.

- [ ] **Step 1: Write the failing tests.** Over a real connection, all three headers are
  on: a JSON reply, an error, a 404, a redirect, a static file, an open stream and a
  malformed address (`/%zz`). The page also has the policy, with the fingerprint of
  the script in a test `index.html`. JSON replies don't have it.
- [ ] **Step 2: Run** `npm test -- src/server/core/http src/server/core/app.test.ts`.
  Expected: FAIL.
- [ ] **Step 3: Implement it.** Set the headers with `reply.raw.setHeader` in the first
  `onRequest` hook, because streams bypass Fastify's own headers. I tried this: it
  covers everything but the malformed address, so wrap `frameworkErrors` too. Work the
  policy out once, when the server starts.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: send the security headers the threat model asks for`

### Task 6: Only the right host name

**Files:**
- Create: `src/server/core/http/host.ts` and its test
- Modify: `src/server/core/app.ts` (`allowRequest` becomes `gate`), `src/server/main.ts`,
  `src/server/core/http/constants.ts`, `scripts/container-smoke.sh`, and tests in
  `app.test.ts` and `main.test.ts`
- Docs: `docs/operations.md:17,41`

**Interfaces:**
- Produces:

```ts
/** Answers only for the host in `publicOrigin`. A page visit to another local name is sent to the right address. */
export function onlyForHost(publicOrigin: string): onRequestAsyncHookHandler;
// BuildAppOptions.gate?: onRequestAsyncHookHandler, set by main.ts to desktopChannel(token) or onlyForHost(publicOrigin)
// API_PROBLEMS.HOST_NOT_ALLOWED: [421, 'Open the factory at its public address, or set the proxy to keep the host name']
```

- [ ] **Step 1: Write the failing test** as one table. Names are compared without the
  port and in any case, because only the name protects against a rebound address:

| Public address | Request | Expected |
|---|---|---|
| `https://factory.example` | `Host: factory.example`, `factory.example:8443` or `FACTORY.EXAMPLE` | answered |
| `https://factory.example` | `Host: evil.example` or `127.0.0.1:3000` | 421 |
| `https://factory.example` | `/healthz` with any host | answered |
| `http://127.0.0.1:3000` | a page visit to `localhost:3000/issues?repo=1` | 307 to `http://127.0.0.1:3000/issues?repo=1` |
| `http://127.0.0.1:3000` | an API call to `localhost:3000` | 421 |
| `http://127.0.0.1:3000` | a page visit to `evil.example` | 421 |

  Also expect one `HOST_NOT_ALLOWED` warning in the log after two refused requests.
- [ ] **Step 2: Run** `npm test -- src/server/core/http/host.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.** Use `isPageNavigation` for page visits. The local names
  are `127.0.0.1`, `localhost` and `[::1]`. The desktop's check keeps its rules.
- [ ] **Step 4: Fix the callers.** Tests that call a server started for
  `https://factory.example` by its address start it for `http://127.0.0.1` instead. In
  the smoke script, `curl_portal` sends `Host: factory.test`, one call without it
  expects 421, and `--browser` restarts the container with
  `FACTORY_PUBLIC_ORIGIN=http://127.0.0.1`. Don't map a made-up host name in Chromium
  instead: I tried, and the portal fails because the page isn't secure.
- [ ] **Step 5: Run** `npm run check && npm test`, then
  `bash scripts/container-smoke.sh podman ~/.npmrc --browser`. Expected: PASS, ending
  with `podman smoke passed: …`.
- [ ] **Step 6: Commit.** `feat: refuse requests for another host name`

### Task 7: Browser tests that fail when something is blocked

**Files:**
- Create: `src/web/shell/e2e.test-helper.ts`, `src/web/shell/page-policy.e2e.test.ts`
- Modify: the five `*.e2e.test.ts` files (import `test` from the helper)

**Interfaces:**
- Produces: `test` and `expect`, where `test` has an automatic fixture that collects
  `securitypolicyviolation` events and fails with the page, the rule and the blocked
  address.

- [ ] **Step 1: Write the fixture, and check that it works.** Add an outside image to a
  page in a temporary test. Expected: FAIL, naming `img-src` and the image. Remove the
  temporary test.
- [ ] **Step 2: Write `page-policy.e2e.test.ts`.** It opens every address under
  `src/web/routes`, signed in, plus a skill with a Mermaid diagram, a run with a
  changed file and an issue with a pasted screenshot. Each shows its heading. A second
  test embeds the portal in a page from `https://other.example`: the frame stays empty.
- [ ] **Step 3: Run** `npm run build && npm run test:browser`. Expected: PASS.
- [ ] **Step 4: Check by hand.** Run the new file in WebKit with
  `npx playwright test page-policy --browser=webkit`, and open the desktop app on
  Windows with `npm run desktop:dev`: it shows the portal, and you can sign in.
- [ ] **Step 5: Commit.** `test: fail when the browser blocks something`

### Task 8: Docs that say what's built

- [ ] **Step 1: Threat model.** B1.2 to B1.5 become "Built". The header block shows the
  real policy and why each addition is there.
- [ ] **Step 2: ADR 0023 rule 17.** Name the two exceptions: inline scripts by
  fingerprint, and GitHub's profile pictures.
- [ ] **Step 3: Remove the spec and this plan.** Check that both documents hold what's
  still needed.
- [ ] **Step 4: Run** `npm test -- src/server/core/architecture-rules.test.ts`. Expected:
  PASS.
- [ ] **Step 5: Commit.** `docs: record the headers and host check as built`

---

## Before each merge

- All pull request checks pass, and the branch is up to date with `main`.
- **Pull request 1:** sign in for real on a local factory, save a setting and sign out.
- **Pull request 2:** the same on a local factory opened as `localhost`, plus the
  checks by hand in Task 7.
- **Code scanning** is a repository setting. Turn it on only when the owner says so.
