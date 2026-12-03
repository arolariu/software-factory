# Software Factory

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Svelte 5 with a same-origin Fastify backend and SQLite, shipped as a Docker image or a desktop install.

## Users

One person per instance: its owner and only requester. They're a developer, architect or team lead on a laptop at 1080 × 720 or larger, with 5–10 runs across 3 repositories, up to about 30.

## Product Purpose

Turn an issue into a team run, from an approved plan through pieces and reviews to one pull request ready for the team. Show at a glance what needs the person, what is moving and what it cost.

## Positioning

A personal control room; decisions first; evidence, not narration; GitHub stays the home of code.

## Operating Context

Today's workbench shell until step 2 of the [control room design](docs/superpowers/specs/2026-11-28-portal-control-room-design.md#delivery-order); then the rail, the top bar with its scope picker, and the pages the spec names: Overview, Runs, a page per run, Issues, Pull requests, Insights, Skills, MCP servers and Settings.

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
- offers a merge button, or merges anything on the person's behalf;
- uses internal names, such as receipts, effects or generations, as words on screen;
- puts one setting in two places, with two behaviors.

Every state shows in one of nine status families, with colour and words:

- Needs your decision is amber, and only a decision the person owes is amber. Needs your action takes a neutral outline with explicit words. Both appear in Needs you.
- Working is blue, Ready is green and Waiting is slate; Done and Stopped take green and slate ink with no fill; Failed is red.
- An unverified or unrecognized state is Unknown: a dashed outline and muted ink, never amber and never a raw code.
- A held run's family follows its pending items, so its chip, its Runs group, Needs you and the needs-you pill always agree. Any decision makes it Needs your decision; otherwise any action makes it Needs your action; with neither, it's Waiting, because only someone else can move it.
- Each held run's reason maps to a family, one line of words and one way out, so a reason is never amber by default and never shows as a raw code.
- A run's ready pull request stays Ready and out of Needs you, to be reviewed and merged on GitHub at the team's pace.
- Stale, unavailable and empty remain distinct states.
- Chip ink reaches 4.5:1 on its fill, and marks that carry meaning reach 3:1. Shape and words carry state as well as colour.

## Evidence on Hand

The [portal control room design](docs/superpowers/specs/2026-11-28-portal-control-room-design.md) is the portal's one source for UI, UX and look. Its sketches use synthetic data, and the build matches its Overview sketch. It builds on the [GitHub team runs design](docs/superpowers/specs/2026-11-28-github-team-runs-design.md) and the [skill and MCP server stores design](https://github.com/arolariu/software-factory/pull/21) (#21), and the [UI benchmark](docs/superpowers/research/2026-11-28-agent-factory-ui-benchmark.md) records the patterns it adopts and where they came from.
