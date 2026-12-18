# Software Factory

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Svelte 5 with static SvelteKit routing and data loading in the browser. One Fastify server serves the portal and same-origin API, with SQLite for local storage. The container image and desktop install ship the same portal.

## Users

One person per instance: its owner and only requester. They're a developer, architect or team lead on a laptop at 1080 × 720 or larger, with 5–10 runs across 3 repositories, up to about 30.

## Product Purpose

Turn a GitHub issue into a reviewed pull request across three managed runtimes — GitHub-managed, factory-managed and Bring-Your-Own-Compute (BYOC). Show the owner what needs a decision, what is moving and what it cost.

## Positioning

A personal control room; decisions first; evidence, not narration; GitHub stays the home of code.

## Operating Context

The [portal rail](src/web/shell/routing/routes.ts) separates repository work from factory administration. The scope picker narrows Overview, Runs, Issues, Pull requests and Insights. A run has its own detail page. The owner manages jobs, agents, plugins, skills, MCP servers, runners and settings separately.

## Capabilities and Constraints

The portal has failed, however polished it looks, if it:

- shows anything from another person's runs or connections;
- shows unmeasured usage, missing data or an unknown state as zero, empty or running;
- lets a repository scope hide something that needs the person;
- uses amber for anything other than a decision the person owes;
- turns the Overview into a second copy of the Runs list;
- offers an action without saying what it will do, or hides why an action is unavailable;
- reorders a list under the person's cursor during a live update;
- ships a second look, such as stray purple, shadows on records or card grids for lists;
- merges without explicit confirmation of the pull request and head the owner reviewed;
- uses internal names, such as receipts, effects or generations, as words on screen;
- puts one setting in two places, with two behaviors.

Every state shows in one of nine status families, with colour and words:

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
