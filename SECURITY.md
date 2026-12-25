# Security policy

## Report a vulnerability privately

**Do not post security details in a public issue, pull request, comment or workflow log.** Email the
address on the [maintainer's GitHub profile](https://github.com/arolariu) with the subject
`Software Factory security report`. Ask for a private channel before you send sensitive details or
attachments.

In the first message, include only:

- The commit or build, if you know it, and whether you use the local server, the Linux container or
  the desktop app.
- What you did, which runtime was involved, what you expected to stay private or to need your
  confirmation, and what happened instead.
- A short description with invented data. Say whether a credential or a private repository was
  exposed, **without sending the data itself**.

Never send tokens, cookies, device or setup codes, vault keys, databases, agent prompts or transcripts,
private repository URLs or full logs. Agree on the disclosure date with the maintainer. For a setup
question or an ordinary bug, use [Support](SUPPORT.md).

## Supported versions

There are no releases yet. Fixes land on `main`. If you can, check whether its latest commit is still affected.

## If something was exposed

1. Revoke the credential where it was issued. Disconnecting a repository, stopping a run or deleting a
   public post does not revoke it.
2. Check who can see the affected issues, pull requests, attachments and Git history.
3. Keep the build information and a timeline without secrets for your private report. Do not try to
   reproduce the problem on someone else's factory.

## What to know before you run a factory

| Area | What the owner needs to know |
|---|---|
| Access | One GitHub account owns the factory. Protect setup codes, and approve only sign-ins you started. Keep a local factory on `127.0.0.1`. To host one, use [HTTPS and private storage](docs/operations.md#linux-container). |
| The factory's computer | Factory-managed runs execute shell commands **as the factory's user**. The run's folder is not a sandbox. Use repositories you trust, and keep unrelated credentials off that computer. |
| What Copilot receives | Drafting and brainstorming have no tools, but still send your text and repository excerpts to Copilot. |
| The repository | Everyone who can read the repository can read the [artifact branch](docs/architecture/data-model.md#artifact-branch). Screenshots, instructions, feedback and job results stay in its history. Check a screenshot before you upload it, even for a draft. |
| Libraries | Saving an agent, skill, plugin or MCP server does not add it to a run. [Listing a server's tools](docs/operations.md#customizations) sends its configured headers to that server, so check the address first. |
| Local data | Protect [both databases, their backups and the vault key](docs/architecture/data-model.md#files-and-backups). Keep a copy of the key somewhere else. Treat diagnostics and [telemetry exports](docs/telemetry.md) as private. |

The [threat model](docs/architecture/threat-model.md) lists each control, how far it is built and the
[risks accepted so far](docs/architecture/threat-model.md#accepted-risks). It is not a certification. A way
around one of those controls is worth a report; an accepted risk is already known.
