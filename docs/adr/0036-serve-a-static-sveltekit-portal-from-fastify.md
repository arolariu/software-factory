---
status: accepted
date: 2026-12-18
supersedes: []
superseded_by: []
amends: ["0002", "0031 point 8", "0032 points 3 and 8"]
amended_by: []
---

# Fastify serves a static SvelteKit portal from the factory origin

SvelteKit builds the Svelte 5 portal as static files and manages routing and page
reads in the browser. The factory keeps one Fastify application server for those
files, authentication, the JSON API, event streams and workers. This decision
changes the frontend framework, not deployment or ownership of the data.

## Context

[ADR 0002](0002-frontend-svelte-static-app-on-the-factory-origin.md) chose a
hand-written router and rejected a framework-owned HTTP server. The portal now
has [13 rail destinations and additional deep links](../architecture/diagrams/x1-portal-sitemap.md),
custom chunk loading, guarded navigation and several refresh implementations.
The shell requests a full historical report even for badges. The browser and
desktop use the same portal and do not need separate backends.

## Decision

1. The portal MUST use SvelteKit's static adapter with client-side routing and
   rendering. Kit MUST NOT start a production HTTP server, proxy credentials,
   run server loaders or prerender private data. Fastify MUST remain the only
   factory application listener, per [ADR 0003](0003-backend-one-node-process-fastify-modular-monolith.md).
2. Both delivery modes MUST ship the web and server outputs together. Fastify
   MUST distinguish page navigations from API, auth, health and asset requests.
   Only fingerprinted files MAY receive immutable caching.
3. `src/web/routes/` and the root layout MUST compose the existing portal slices
   around the shared shell. The web tier MAY contain the Kit template, hooks,
   parameter matchers and declarations. Route files MUST NOT import server code;
   the shell MUST NOT become a second page dispatcher. Browser telemetry MUST
   initialize in the client entry hook before portal reads.
4. Layout and route loaders MUST own initial reads and targeted refreshes. They
   MUST NOT replay commands, start authorization or perform speculative account
   work. Live subscriptions and ongoing operations MUST retain explicit owners.
   The global attention read MUST preserve checked access and weekly usage
   without constructing historical run cards.
5. Existing links, leave guards, return focus, scope and draft isolation MUST
   survive the transition. Kit MAY store numeric viewport offsets and ordinary
   router bookkeeping in tab storage. Search terms, draft text, queue filters,
   file selections and evidence MUST NOT be serialized into history or storage.

## Considered options

- **Custom SPA plus a smaller read.** Less migration work, but leaves the
  navigation and data-loading conventions in application code.
- **Static SvelteKit plus Fastify.** Chosen. Standard page
  composition without a second application server.
- **Server-rendered Kit handler or separate frontend backend.** May improve
  first render or support different clients, but introduces another request
  lifecycle without a demonstrated need here.

## Consequences

The portal gains a framework dependency and generated route types. The factory
still boots without a frontend service and keeps its existing storage and worker
lifecycle. The migration must verify real browser history, request counts, image
packaging and desktop entry points; a static build alone is not proof of parity.

## References

- Owner's written decision on 2026-12-18: "Accept ADR 0035 in writing and proceed with native implementation."
  This SvelteKit record was numbered 0035 at approval. It became 0036 under
  [ADR 0000, rule 12](0000-record-decisions-as-adrs-and-diagrams-as-code.md#lifecycle)
  because [work-item brainstorming](0035-work-item-brainstorms-use-a-private-message-board.md)
  merged first. The decision is unchanged.
- [Design and acceptance criteria](https://github.com/arolariu/software-factory/blob/a87f8565f26feeb97c33f5b6bf5a3583f12ef514/docs/superpowers/specs/2026-12-18-sveltekit-static-portal-design.md)
- [ADR 0031](0031-vendor-neutral-opentelemetry-with-unified-console-sink.md) and
  [ADR 0032](0032-vertical-slice-architecture-across-shared-server-and-web.md)
- [Static SPA](https://svelte.dev/docs/kit/single-page-apps),
  [routing](https://svelte.dev/docs/kit/routing) and
  [snapshots](https://svelte.dev/docs/kit/snapshots), checked 2026-12-18
