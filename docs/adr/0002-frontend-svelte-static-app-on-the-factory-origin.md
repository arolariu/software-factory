---
status: accepted
date: 2026-11-28
supersedes: []
superseded_by: []
amends: []
amended_by: ["0032", "0036"]
---

# Frontend: a Svelte app compiled to static files and served from the factory's origin

The portal is a Svelte 5 single-page app. Vite compiles it into static files, and the factory server serves them from the same origin as its API. There is no frontend server, no server-side rendering, and no CSS or component framework. The browser talks only to the factory; every call to GitHub or Copilot happens on the server.

We chose this because the portal is a dense, interactive workbench for one signed-in requester, not a public website:

- **Nothing in it benefits from server rendering.**
- **A separately hosted frontend wouldn't pay for itself.** It would add a second deployment, cross-origin cookies and CORS.
- **Svelte keeps the bundle small.** It compiles components into small JavaScript with a light runtime, which suits the desktop WebView and slow connections.
- **Svelte keeps state close to its markup.** Its runes keep a view's state next to the markup that uses it.

The decision covers:

- **Build and serving.**
  - Vite builds `src/web` into `dist/web`: one `index.html` and fingerprinted assets.
  - The server serves those assets as immutable. It returns `index.html` for page navigations outside `/api`, `/auth`, `/healthz` and `/assets`.
  - `/api/*`, `/auth/*`, `/healthz` and missing assets never fall back to the app.
- **Routing.**
  - The app shell chooses the view from the URL path, and top-level sections are ordinary links.
  - Views that keep state in the URL, such as the repository workbench, use the History API.
  - A router library comes in only if nested views make the hand-written routes hard to follow.
- **Contract.**
  - The wire types come from the TypeBox schemas in `src/shared/api`, which the server also validates against.
  - The portal imports the types, plus the small route-ID pattern, so the validation code stays on the server.
  - Nobody writes a DTO type by hand.
- **State.**
  - Each view fetches its own data, keyed by connection and view, so one repository's rows never appear under another connection.
  - Version tickets stop a late response from overwriting a newer one.
  - Browser state is disposable, and nothing private is kept in browser storage.
- **Styling.** Hand-written CSS with custom properties for color, type, radius and spacing tokens:
  - a light theme;
  - compact density;
  - designed for a laptop screen of 1080 × 720 and up.

  The [design system](../../DESIGN.md) describes the visual language.
- **Untrusted content.**
  - Provider Markdown is converted with marked, then sanitized with DOMPurify before it is inserted.
  - Provider HTML is sanitized directly, and plain text stays text.
- **Tests.** Components run in a real browser through Vitest's browser mode on Playwright. Tests sit next to their modules, and the portal is held to the same 95% coverage gate as the server.

## Considered options

- **SvelteKit, or another full-stack framework with server rendering.**
  - For: the framework would own routing and data loading.
  - Against: server rendering does nothing for a signed-in workbench. A framework-owned server would also compete with Fastify for the HTTP edge, sessions and CSRF.
  - Rejected.
- **React with a component kit.**
  - For: the largest ecosystem.
  - Against: a heavier runtime and more state-management choices to make. The kit's defaults would also work against the dense, record-first layout.
  - Rejected.
- **A separately hosted static frontend calling the API cross-origin.**
  - For: free hosting for the UI.
  - Against: a second deployment, CORS and cross-site cookies, while the backend would still need a host and a disk.
  - Rejected in favor of [one origin](0005-how-the-parts-connect.md).
- **Server-rendered HTML with small enhancements.**
  - For: few moving parts.
  - Against: the live run view and the inline accordions would need a second rendering path.
  - Rejected.

## Consequences

- **One artifact, one origin.** The same `dist/web` ships in the container and in the desktop edition. The session cookie stays host-only and `SameSite=Lax`.
- **The server decides what the portal shows** ([ADR 0005](0005-how-the-parts-connect.md)), including:
  - whether **Start run** is enabled;
  - what a plan decision may do;
  - what needs attention.

  The portal formats and asks; it doesn't decide.
- **The run view will be the largest screen.** It loads as its own chunk and is built from panels small enough to test on their own.
- **No realtime client library.** The live updates proposed in ADR 0005 use the browser's built-in `EventSource`.
- **Out of scope:** a dark theme, mobile layouts and localization. The tokens leave room for a later theme without touching components.

For details, see the [portal](../../src/web/), [dependency manifest](../../package.json)
and [sitemap](../architecture/diagrams/x1-portal-sitemap.md).

## Amendments

- 2026-12-16: Proposed [ADR 0032](0032-vertical-slice-architecture-across-shared-server-and-web.md)
  replaces the monolithic `src/shared/api` schema map and flat `src/web` feature folders
  with `src/shared/{core,slices/*}` and `src/web/{shell,slices/*}` while preserving the
  same-origin Svelte 5 static build and shared TypeBox wire contracts.
- 2026-12-18: Accepted [ADR 0036](0036-serve-a-static-sveltekit-portal-from-fastify.md)
  replaces hand-written routing with client-side SvelteKit while keeping static
  delivery, one origin and no frontend server.
- 2026-12-23: The wire types named under **Contract** come from the TypeBox schemas in
  `src/shared/slices/*/schemas.ts`, a file beside it for a larger topic such as
  [brainstorms](../../src/shared/slices/issues/brainstorm.ts), or
  [`src/shared/core/`](../../src/shared/core/) for those no slice owns.
  `src/shared/api` no longer exists. The rest of that point stands.
- 2026-12-24, matching the code: the portal also runs some shared code in the browser, such as
  [agent files](../../src/shared/slices/agents/format.ts), [image checks](../../src/shared/slices/artifacts/attachments.ts)
  and [cron expressions](../../src/shared/slices/jobs/cron.ts). It gives quick feedback; the server
  still validates every request.
- 2026-12-24: [run activity](../../src/web/slices/runs/activity-client.ts) and
  [brainstorms](../../src/web/slices/issues/brainstorm-api.ts) use `EventSource` today. One
  stream for the whole factory is still proposed (ADR 0020).
- 2026-12-24: The browser loads one thing from elsewhere: the owner's profile picture, from
  `avatars.githubusercontent.com`. The owner approved this with the design of the
  [page policy](../architecture/threat-model.md#the-portals-headers), which allows no other
  host. Every call to GitHub or Copilot still happens on the server.
