# Security policy

## Report a vulnerability privately

**Do not open a public issue, discussion or pull request with security details.**
Use **Report a vulnerability** on the [Security tab](https://github.com/arolariu/software-factory/security)
if GitHub offers it. Otherwise, use the contact address published on the
[maintainer's GitHub profile](https://github.com/arolariu) to request a private
conversation about Software Factory.

In the first message, identify the affected version or commit, deployment type
(local, container, desktop or runner), affected feature and likely impact. Use
synthetic data. Agree on a private channel before sharing sensitive details or
attachments. Coordinate disclosure with the maintainer.

Never send credentials, device or pairing codes, vault keys, session cookies,
unsanitized logs, database copies, private repository content or agent transcripts.
If a credential was exposed, revoke it with its issuer; removing it from a post
or disconnecting a repository does not revoke it.

## Operating boundaries

- A factory has **one owner**. Keep the development server on loopback. Use
  HTTPS ingress and private, host-local storage for [hosted deployments](docs/operations.md#linux-container).
- Factory-managed runs can execute repository commands on the factory host.
  Use repositories you trust and isolate the host from unrelated workloads.
  Inspect planned changes and the final pull request before merging.
- Treat the [artifact branch](docs/architecture/data-model.md#artifact-branch)
  like repository content. Uploaded screenshots, instructions, feedback and job
  results can remain in Git history even if you abandon a draft.
- Protect [both databases and their matching vault key](docs/architecture/data-model.md#files-and-backups).
  Keep diagnostic files and [telemetry exports](docs/telemetry.md) private.

For a setup problem or a non-sensitive bug, use [Support](SUPPORT.md).
