# Software Factory

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Svelte 5 with static SvelteKit routing and browser-side data loading. One
Fastify server serves the portal and same-origin API, with local SQLite stores.
The same portal ships in the container image and Tauri desktop shell. The desktop
app keeps running in the tray when its window closes, and says when it needs the owner.

## Users

One GitHub account owns each instance. Design for a developer switching
between several repositories and concurrent runs on a laptop. The
1080 × 720 reference viewport is a design target, not an access requirement.

## Product Purpose

Turn an open issue into a reviewed pull request. The owner selects
one [runtime](docs/architecture/runtime-capability-matrix.md) per run, approves
the plan and decides whether to merge. Show what needs a decision, what is
moving and what it cost.

## Positioning

Put decisions and their evidence first. GitHub remains the home of the
issue, branch, plan, review files and pull request.

## Operating Context

The [portal rail](src/web/shell/routing/routes.ts) separates repository work from factory administration. The scope picker narrows Overview, Runs, Issues, Pull requests and Insights. A run has its own detail page. The owner manages jobs, agents, plugins, skills, MCP servers and settings separately.

## Capabilities and Constraints

The portal has failed, however polished it looks, if it:

- shows anything from another person's runs or connections;
- shows unmeasured usage, missing data or an unknown state as zero, empty or running;
- lets a repository scope hide something that needs the person;
- uses amber for anything other than a decision the person owes;
- turns the Overview into a second copy of the Runs list;
- offers an action without saying what it will do, or hides why an action is unavailable;
- reorders a list under the person's cursor during a live update;
- replaces the shared palette and ruled records with unrelated page-specific styles;
- merges without explicit confirmation of the pull request and head the owner reviewed;
- uses internal names, such as receipts, effects or generations, as words on screen;
- puts one setting in two places, with two behaviors.

Use the [nine status families](src/web/shell/ui/status-families.ts) with colour and words:

- Needs your decision is amber, and only a decision the person owes is amber. Needs your action takes a neutral outline with explicit words. Both appear in Needs you.
- Working is blue, Ready is green and Waiting is slate; Done and Stopped take green and slate ink with no fill; Failed is red.
- An unverified or unrecognized state is Unknown: a dashed outline and muted ink, never amber and never a raw code.
- A held run's family follows its pending items, so its chip, its Runs group, Needs you and the needs-you pill always agree. Any decision makes it Needs your decision; otherwise any action makes it Needs your action; with neither, it's Waiting, because only someone else can move it.
- Each held run's reason maps to a family, one line of words and one way out, so a reason is never amber by default and never shows as a raw code.
- A merge-ready run can ask for the owner's decision even if the pull request is still a draft. The owner can merge in the portal or on GitHub.
- Stale, unavailable and empty remain distinct states.
- Chip ink reaches 4.5:1 on its fill, and marks that carry meaning reach 3:1. Shape and words carry state as well as colour.

## Evidence on Hand

Use the [design system](DESIGN.md) for presentation, the [portal](src/web/) and its colocated browser tests for interactions, and the [run projection](src/server/slices/runs/control-room.ts) for pending decisions. [ADR 0026](docs/adr/0026-owner-initiated-in-portal-pull-request-merge.md) governs explicit owner merges.
