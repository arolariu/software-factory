# Security policy

## Report a vulnerability privately

**Do not post security details in a public issue, pull request, comment or
workflow log.** Email the contact address on the
[maintainer's GitHub profile](https://github.com/arolariu) with the subject
`Software Factory security report`. Ask for a private channel before sending
sensitive details or attachments.

In the first message, include only:

- The affected commit or build, if known, and whether you use the local
  server, Linux container, desktop app or a separate runner.
- The affected workflow and runtime, what you expected to stay private or
  require confirmation, and the impact you observed.
- A minimal description using synthetic data. Say whether a credential or
  private repository was exposed, **without sending the actual data**.

Never send tokens, cookies, device or pairing codes, vault keys, database
copies, agent prompts or transcripts, private repository URLs or full logs.
Coordinate disclosure with the maintainer. For an ordinary setup question or
non-sensitive defect, use [Support](SUPPORT.md).

## If something was exposed

Revoke affected credentials at the issuer. Disconnecting a repository,
stopping a run or deleting a public post does not revoke a credential.
Check the visibility of published issues, PRs, attachments and Git history.
Keep the affected build information and a sanitized timeline for the private
report. Do not reproduce the incident against another person's instance.

## Operating boundaries

| Boundary | What the owner or operator needs to know |
|---|---|
| Instance | One GitHub account owns the instance. Protect setup codes and only approve device flows you initiated. Keep development on loopback. Use [HTTPS ingress and private storage](docs/operations.md#linux-container) for hosting. |
| Factory host | Factory-managed runs can execute repository shell commands **as the service account**. A workspace is not a sandbox. Use trusted repositories and keep unrelated credentials off the host. Tool-less drafting still sends context to Copilot. |
| Runner | Pair only machines you control. A BYOC container is not a separate VM. The runner handles repository access and the session uses Copilot access. Review pinned content and remote tool destinations before starting work. |
| Repository | The [artifact branch](docs/architecture/data-model.md#artifact-branch) has the repository's visibility. Screenshots, instructions, feedback and job results can remain in Git history. Review attachments before uploading, even for drafts. |
| Local data | Protect [both databases, backups and the vault key](docs/architecture/data-model.md#files-and-backups). Escrow the key separately. Treat diagnostics and [telemetry exports](docs/telemetry.md) as private. |

See the [current data flows](docs/architecture/diagrams/t1-trust-boundaries-and-data-flows.md)
for implemented boundaries. The [threat model](docs/architecture/threat-model.md)
also covers proposed controls; it is not a security certification.
