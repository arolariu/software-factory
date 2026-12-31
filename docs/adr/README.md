# Architecture decision records

This register explains **why** the software is built the way it is. For what it does today, start
with the [architecture overview](../architecture/README.md).

- An **accepted** record is policy: code must follow it. If two accepted records conflict and neither
  names the other, raise an `adr-conflict` issue.
- A **proposed** record is not approval, even if the code already works that way. Only the owner accepts one.
- The **Context** of a record describes the code at the time, so its paths can be outdated. Migrations 1 to 56,
  which some records name, are gone: [ADR 0038](0038-one-schema-and-upgrades-from-v56.md) replaced them with
  schema files.

[ADR 0000](0000-record-decisions-as-adrs-and-diagrams-as-code.md) sets the format and lifecycle; start a
new record from the [template](template.md).

## Accepted

| ADR | Decision | Amended by | In the code |
|---|---|---|---|
| [0000](0000-record-decisions-as-adrs-and-diagrams-as-code.md) | Record decisions as ADRs and draw diagrams as code | None | [Diagram index](../architecture/diagrams/README.md) |
| [0002](0002-frontend-svelte-static-app-on-the-factory-origin.md) | Serve a static Svelte portal from the factory's own origin | 0036 for routing, proposed 0032 for the folder layout. The owner's [profile picture](../architecture/threat-model.md#the-portals-headers) is the one thing the page loads from elsewhere | [Browser to server](../architecture/README.md#from-the-browser-to-the-server) |
| [0003](0003-backend-one-node-process-fastify-modular-monolith.md) | Run one Node process with Fastify modules | Proposed 0032 for the folder layout | [Server components](../architecture/diagrams/c3a-factory-server-components.md) |
| [0004](0004-storage-embedded-sqlite-and-a-separate-vault.md) | Store data in embedded SQLite and credentials in a separate vault | 0038 for the schema and settings, proposed 0014, 0021, 0029, 0030 and 0035 | [Data model](../architecture/data-model.md) |
| [0011](0011-one-owner-per-factory-and-every-capability-on.md) | One owner per factory, and preconditions instead of feature flags | 0026, 0037, proposed 0041 | [Claim, connect and sync](../architecture/README.md#claim-connect-and-sync) and [bounded snapshot reads](../architecture/diagrams/s2-connect-a-repository-and-sync.md) |
| [0026](0026-owner-initiated-in-portal-pull-request-merge.md) | The owner can merge a reviewed head in the portal | Proposed 0034 and 0041 | [Owner commands](../architecture/run-engine.md#owner-commands) and [time-limited PR evidence](../architecture/diagrams/s10-needs-you.md) |
| [0036](0036-serve-a-static-sveltekit-portal-from-fastify.md) | Build the portal with static SvelteKit, still served by Fastify | None | [Portal sitemap](../architecture/diagrams/x1-portal-sitemap.md) |
| [0037](0037-two-execution-runtimes.md) | Two runtimes, GitHub-managed and factory-managed, behind one contract | None | [Runtime matrix](../architecture/runtime-capability-matrix.md) and [skill history outside execution](../architecture/diagrams/m5-customization-versions.md) |
| [0038](0038-one-schema-and-upgrades-from-v56.md) | Create new databases from one schema, and upgrade existing ones from v56 | None | [Database guide](../architecture/database.md) |
| [0039](0039-the-server-drives-the-desktop-app.md) | The server drives the desktop app, and the page gets no native permissions | None | [Desktop messages](../architecture/README.md#desktop-messages) |

## Proposed

**Built** means the code works this way today. It does not mean the owner accepted the record.

| ADR | Proposal | State |
|---|---|---|
| [0005](0005-how-the-parts-connect.md) | One origin; the server owns state, access and recovery | Built, except one shared stream of events. Later records refine single points |
| [0012](0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) | A GitHub-managed run uses one draft pull request from plan to review | Built, with the differences listed at its top. See the [sequence](../architecture/diagrams/s5-github-managed-run.md) |
| [0014](0014-work-items-are-drafted-offline-and-published-through-the-connector.md) | Draft work items without tools; publish on the owner's click | Partly built: ordinary drafts stay in memory; publication receipts survive restart. See [drafting](../architecture/diagrams/s4-draft-and-publish-a-work-item.md) |
| [0015](0015-one-connector-per-platform-and-azure-devops-writes.md) | One connector per platform, and Azure DevOps writes | Not built. 0033 and 0034 change it |
| [0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) | One state machine and one effect ledger for every run | Partly built: both runtimes share them, and the record says which rules match the code. See the [run engine](../architecture/run-engine.md) |
| [0020](0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) | Poll the platforms and push every change through one stream | Partly built: runs are polled, and activity is saved before it is streamed, with one stream per run. There is no regular poll of issues and pull requests, no shared rate budget, no change notices and no single stream |
| [0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) | Each table has one owner, and migrations have timestamped names | Built, except checking and rotating backups. 0038 dropped its migration ledger. See [how to change the schema](../architecture/database.md#change-the-schema) |
| [0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) | One approval at sign-in covers everything on GitHub | Not built: there are [separate grants](../architecture/diagrams/s1-sign-in-claim-and-grants.md). 0033 proposes linked accounts instead. In the desktop app a session lasts until sign-out, as 0039 decided |
| [0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) | Treat agents and platform text as untrusted | Mostly built, including access levels, the host check and the [page policy](../architecture/threat-model.md#the-portals-headers). The [threat model](../architecture/threat-model.md) lists each control and its limits |
| [0024](0024-the-factory-pins-sdk-runtime-and-protocol-versions.md) | Pin SDK, runtime and protocol versions exactly | Built, except checking the version of the running Copilot runtime, its error codes and release tags |
| [0025](0025-pull-requests-run-tests-coverage-and-a-build.md) | Every pull request runs tests, coverage and a build | Built, but `main` does not require the checks, and the coverage gates are 95%, not the 99% it follows up with |
| [0029](0029-scheduled-jobs-on-the-artifact-branch.md) | Keep scheduled jobs on the artifact branch and claim each slot there | Built. See [job claims](../architecture/diagrams/s15-job-claims.md), [bounded drift review](../architecture/diagrams/s13-artifact-sync.md) and [coordinated calendar upgrade](../operations.md#upgrade-job-calendars) |
| [0030](0030-factory-managed-local-sdk-orchestrator.md) | Factory-managed runs plan, build, review and resolve conflicts locally | Built. See the [sequence](../architecture/diagrams/s6-factory-managed-run.md) |
| [0031](0031-vendor-neutral-opentelemetry-with-unified-console-sink.md) | Sanitized OpenTelemetry output, with no external service needed | Built. See [telemetry](../telemetry.md) |
| [0032](0032-vertical-slice-architecture-across-shared-server-and-web.md) | Vertical slices with checked boundaries | Built, except that the type baseline still lists 34 unchecked JSON reads, which 0040 proposes to remove. Its amendments set [where types live](../../CONTRIBUTING.md#where-types-live) and [a limit for every function](../../CONTRIBUTING.md#keep-functions-small). See the [building blocks](../architecture/README.md#building-blocks) |
| [0033](0033-enterprise-repository-connectors.md) | Connect GitHub Enterprise and Azure DevOps with linked accounts | Started: URL inspection, profile storage, linked GitHub sign-in and grant bindings exist. Only grant bindings are in use. No route or page calls the rest |
| [0034](0034-classic-git-local-repositories.md) | Run against a Git repository on the factory host | Built. See the [owner guide](../operations.md#classic-git) |
| [0035](0035-work-item-brainstorms-use-a-private-message-board.md) | Brainstorm a work item with several agents on a private board | Built. See the [owner guide](../operations.md#brainstorm-a-work-item) |
| [0040](0040-stored-json-is-checked-before-it-gets-a-type.md) | Check stored JSON before it gets a type, and stop only the work that needs a bad row | Not built: the baseline still lists 34 unchecked reads. See [Contributing](../../CONTRIBUTING.md#where-types-live) |
| [0041](0041-standalone-pull-requests.md) | Review and merge standalone pull requests without a run | [Portal commands](../operations.md#standalone-pull-requests) |
| [0042](0042-releases-and-updates-from-github.md) | Releases and updates come from GitHub, and the desktop app installs only what its own key signed | Built, but no release has been made yet, so the release workflow has not run for real. Extends 0023 with the boundary from GitHub to the owner's computer, and builds on 0039. See [the banner, the check and the web command](../operations.md#update-the-app), [how to release a version](../operations.md#release-a-version), the [desktop update](../architecture/diagrams/s16-update-the-desktop-app.md) and [threats](../architecture/threat-model.md) B13.1 to B13.4 |
| [0043](0043-repository-information-branch.md) | Publish a repository information index on an independent Git branch | Proposed. Manual indexing, local folder and format approvals with [oversized file counts](../operations.md#index-a-repository), immediate revocation on narrowing, multilingual lexical profiles, [structural links](../architecture/README.md#structural-index-capabilities), [four offline model recipes and packaged CPU checks](../architecture/README.md#offline-embedding), read-only verification of the exact version 4 or 5 selection and explicit rebuilds of locally trusted older recipes are implemented. Both connectors support [reviewed Factory defaults and sparse overrides in Repositories](../operations.md#choose-information-settings), incremental refresh, receipt reconciliation after restart and server-only [configurable candidate discovery, model-specific ranking policies and exact resolution](../architecture/README.md#candidate-discovery-and-resolution) with digest-based copy exclusions. Related evidence is not proof. No portal search or change to issue drafting. |
| [0044](0044-github-repository-cache.md) | Fetch GitHub history once per connection | Proposed. Background acquisition, local indexing, guarded root and large pack publication, conditional small updates, [recovery](../operations.md#index-a-repository) and independent run clones are implemented. An optional index fetch can fail independently of source preparation. |
| [0046](0046-verify-release-pinned-index-packs.md) | Verify release-pinned index packs with owner approval | Proposed. Release-pinned language and model catalogs, [verified pack store](../architecture/threat-model.md#repository-information), owner-approved downloads for indexing and adoption, [storage inventory, reviewed predownload and idle removal in Repositories](../operations.md#manage-pack-storage), [offline provisioning](../operations.md#provision-language-packs-offline) and runtime-only distribution are implemented. |

## Retired

These records no longer apply and their files are gone. A number is never reused. Each link opens the
full text in git history.

| ADR | What it proposed | Status | What applies now |
|---|---|---|---|
| [0001](https://github.com/arolariu/software-factory/blob/59739383e9ee037070380f1a4a4a7dbc7623c9e7/docs/adr/0001-github-runs-github-managed-or-factory-managed.md) | Two work modes for GitHub, with cloud sessions created through the SDK | Superseded by 0010 | 0037 |
| [0006](https://github.com/arolariu/software-factory/blob/6d6008f4248cbf1b3c91936d12f775a23c5394c7/docs/adr/0006-skills-and-mcp-servers-reach-agents-through-byoc-runners.md) | The first delivery of skills and MCP servers to agents | Superseded by 0016 and 0017 | 0037 |
| [0007](https://github.com/arolariu/software-factory/blob/af3f9c5c577efd50428d24689e1102e66f4ff329/docs/adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) | Container sessions on a paired host | Deprecated | 0037 |
| [0008](https://github.com/arolariu/software-factory/blob/af3f9c5c577efd50428d24689e1102e66f4ff329/docs/adr/0008-runners-reach-the-factory-over-one-iroh-link.md) | Peer transport to that host | Deprecated | 0037 |
| [0009](https://github.com/arolariu/software-factory/blob/af3f9c5c577efd50428d24689e1102e66f4ff329/docs/adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md) | Credentials issued per lease | Deprecated | 0037 |
| [0010](https://github.com/arolariu/software-factory/blob/a87f8565f26feeb97c33f5b6bf5a3583f12ef514/docs/adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) | Three runtimes behind one contract | Superseded by 0037 | 0037 |
| [0013](https://github.com/arolariu/software-factory/blob/7f35b93f365a499d1fe2d9d71029ef10448a5083/docs/adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) | A single local session with file tools only | Superseded by 0030 | 0030 |
| [0016](https://github.com/arolariu/software-factory/blob/af3f9c5c577efd50428d24689e1102e66f4ff329/docs/adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) | Plugins delivered to sessions on a paired host | Deprecated | 0037 |
| [0017](https://github.com/arolariu/software-factory/blob/af3f9c5c577efd50428d24689e1102e66f4ff329/docs/adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) | Remote MCP tool calls through a gateway | Deprecated | 0037 |
| [0019](https://github.com/arolariu/software-factory/blob/8b9bd6425c56f19dd184af7c9b6a88e210347088/docs/adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) | Scheduling sessions on a paired host | Deprecated | 0037 |
| [0027](https://github.com/arolariu/software-factory/blob/8b9bd6425c56f19dd184af7c9b6a88e210347088/docs/adr/0027-byoc-runner-embedded-ui-and-per-user-service.md) | A per-user service with its own page | Deprecated | 0037 |
| [0028](https://github.com/arolariu/software-factory/blob/8b9bd6425c56f19dd184af7c9b6a88e210347088/docs/adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md) | The gateway's transport and published metadata | Deprecated | 0037 |
| [0045](https://github.com/arolariu/software-factory/blob/e923261186f7ef6e7feb228f0ddc9d61be096086/docs/adr/0045-bind-csharp-calls-with-a-bundled-compiler.md) | Bind C# calls with a bundled offline compiler | Unmerged proposal withdrawn on 2026-12-30. The owner chose “Structural language packs only” and “No compiler or guessed call graph.” It never amended 0003. | 0043, 0046 (proposed) |

## Issue decisions

[Issue decisions](issue-decisions.md) keep the reasons behind completed runs, such as the desktop shell,
Sync recovery, visual evidence and Insights. They are not numbered or accepted ADRs.
