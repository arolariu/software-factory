# T1 · Trust boundaries and data flows

Which data leaves the process, and which data is visible to repository readers?

```mermaid
flowchart TB
  Owner["Owner browser or WebView"] <-->|Session, owner actions, rendered data| HTTP["Fastify routes"]
  Owner -->|Loads the owner's profile picture| GitHub
  HTTP --> App["Factory modules"]
  App <-->|Application records including private boards| DB[("factory.sqlite")]
  App <-->|Purpose-bound credentials| Vault[("Encrypted vault")]
  App <-->|Device flows, API and Git| GitHub["GitHub.com"]
  Owner -->|Loads the owner's profile picture| GitHub
  App -->|Issue edits, plan and review files, PR updates| Repo["Target repository"]
  App -->|Approved directory, verified refs| Local["Same-host Git repository"]
  Local -->|Committed source and untrusted tracker records| App
  App -->|Attachments, metadata and jobs| Branch["Artifact branch"]
  Repo -->|Untrusted text and code| App
  App -->|Fenced context| SDK["Local Copilot runtime"]
  SDK -->|Model requests| Copilot["Copilot"]
  SDK -->|Run tools only| Shell["Workspace and host shell"]
  App -->|Fenced brief, context and stage-specific posts| Peers["B4 · Tool-free brainstorming peers"]
  Peers -->|Independent model requests| Copilot
  Peers -->|Untrusted JSON checked by Issues| App
  App <-->|Owner-approved HTTPS tool discovery| MCP["Public MCP server"]
  App -->|Approved fixed HTTPS paths, no credentials| Packs["cdn.jsdelivr.net and raw.githubusercontent.com"]
  Packs -->|Untrusted grammar WASM and JSON rules| App
  App <-->|Verified pinned files| Store[("Private packs directory")]
  App -->|Sanitized operational records| Sink["Telemetry outputs"]
  App -->|Titles of waiting work, only while signed in| Native["Desktop app"]
  HTTP -->|Approved actions: settings and folders| Native
  Owner -->|In the app: zoom, quitting, saved view state| Native
  Native -->|In the app: events, such as a page to open| Owner
  Native -->|Page requests with a channel token, vault key at the start| HTTP
  Native -->|On macOS and Linux: one fixed question| OwnerShell["Owner's shell"]
  OwnerShell -->|Folders of the owner's tools| Native
  App -->|Plain request for latest.json, nothing about the owner| Releases["GitHub Releases of this repository"]
  Native -->|Download of a package, installed only if its signature matches| Releases
```

The [Classic Git connector](../../adr/0034-classic-git-local-repositories.md)
accepts a host-approved folder, not a path supplied by the web page.
The artifact branch has repository visibility. Instructions, feedback or screenshots
can disclose information even when no credential is present. Factory-managed shell
commands run as the service account, not in an OS sandbox. Do not run untrusted code
on a sensitive host. [Listing tools](../../operations.md#customizations) can send
configured headers to the selected server. Neither runtime invokes those tools.
[T2](t2-telemetry-flow.md) shows the diagnostic path.

[Language packs](../threat-model.md#repository-information) disclose the
factory's address and selected assets to their hosts, not repository paths or
contents. Neither a repository nor a host can choose a download location.

Peer sessions have no checkout or tools. Sessions on a shared process
belong to the same board and account. Each fresh verdict session excludes
that peer's current proposal and all current verdicts. The owner reads the
library, [board](m3-brainstorm-states.md) and recaps over authenticated HTTP
under the original repository binding. Live notices contain no post text.
Only the approved work item and connector metadata go to
GitHub or Classic Git, not a discussion checkpoint.

The desktop app starts the server and reads its output pipe. On it the server says
[what's waiting for the owner](../README.md#desktop-messages), with titles that strangers may
have written. It cleans and shortens them first, and never logs them
([B12.3](../threat-model.md#threats-per-boundary)). The page has no native commands. It asks
the server, which approves each action first, and the app gives the page only the result
([B12.4](../threat-model.md#threats-per-boundary)). In the app every request of the page goes
through it, and it adds a token that only it and the server know. Three things go straight to the app,
because they have to work without a server: the size of the page, quitting, and a copy of the
view state that the portal saves. On macOS and Linux the app runs the owner's shell once, only to
learn where tools such as `npm` are ([B12.7](../threat-model.md#threats-per-boundary)).

To tell the owner about a newer version, the server reads `latest.json` from this repository's
GitHub Releases and sends nothing about the owner or the installation. The desktop app
downloads a package from there, and installs it only if its signature matches the key built into
the app ([B13.1 to B13.4](../threat-model.md#threats-per-boundary),
[S16](s16-update-the-desktop-app.md)).

This shows current paths, not every proposed boundary in the [threat model](../threat-model.md).
See [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
and [the storage inventory](../data-model.md).
