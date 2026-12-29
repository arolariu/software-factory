---
name: publish-factory-version
description: Use when the owner of this repository wants to publish a new version of Software Factory, tag vX.Y.Z, test the updater with a real release, or resume, re-run or withdraw a release that is under way.
---

# Publish a version

Takes a version number to a published release that installed copies update to. [Release a version](../../../docs/operations.md#release-a-version) says why each step exists. This skill gives the order, the commands and the checks.

You do the work. The owner decides, in this conversation, at these points: merging the version PR, pushing the tag, cancelling a run, deleting a tag or a branch, deleting, publishing or withdrawing the draft, and withdrawing a release. Stop at each, say what will happen, and wait for a yes. Ask at each point even after "just do it all": each one is public and hard to undo.

The owner also approves the `release` environment on GitHub, by hand, because that approval lets the workflow use the signing key. Send them the link and wait. Never approve it for them with `gh api`.

Run everything in Bash from the root of a checkout whose `origin` is `arolariu/software-factory`. On Windows that is Git Bash. `gh` takes the repository from `origin`, and `gh api` fills in `{owner}/{repo}`. Replace `X.Y.Z`, `<pr>`, `<head>`, `<sha>` and `<run>` with the real values.

## 1. Look

```bash
git fetch origin --tags
git status --short
git show origin/main:package.json | grep -m1 '"version"'
git tag --list 'v*' --sort=-version:refname | head -3
gh pr list --state open --json number,headRefName --jq '[.[] | select(.headRefName | startswith("release/"))]'
gh release list --limit 3
gh run list --workflow release.yml --limit 3
```

Check the one-time setup. These commands only read:

```bash
gh api 'repos/{owner}/{repo}/environments/release' --jq '[.protection_rules[] | select(.type == "required_reviewers") | {reviewers: [.reviewers[] | .type + " " + (.reviewer.login // .reviewer.slug)], prevent_self_review}]'
gh api 'repos/{owner}/{repo}/environments/release/deployment-branch-policies' --jq '[.branch_policies[] | .type + " " + .name]'
gh api --paginate 'repos/{owner}/{repo}/environments/release/secrets' --jq '.secrets[].name'
gh api --paginate 'repos/{owner}/{repo}/actions/secrets' --jq '.secrets[].name'
gh api 'repos/{owner}/{repo}/rulesets' --jq '[.[] | select(.target == "tag") | {id, name, enforcement}]'
gh api 'repos/{owner}/{repo}/rulesets/<id>' --jq '{enforcement, include: .conditions.ref_name.include, exclude: .conditions.ref_name.exclude, rules: [.rules[].type], bypass: [(.bypass_actors // [])[] | .actor_type + " " + (.actor_id | tostring)]}'
```

The last command takes each `id` that the one before it lists. The setup is complete when:
- the only reviewer is `User <owner>`, with `prevent_self_review` false. Any one reviewer can approve, so another user or a team could unlock the signing key.
- the policy is `tag v*`
- both `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` are environment secrets, and neither is a repository secret, which any workflow could read without the approval
- an `active` tag ruleset includes `refs/tags/v*` or `~ALL`, excludes nothing, has the rules `creation`, `update` and `deletion`, and lets only `RepositoryRole 5` bypass. That is the admin role, so only the owner can push a release tag.

ADR 0042 requires all four. If one is missing, walk the owner through **Once, before the first release** in the guide. Only they have the private key and the settings. Steps 2 to 4 can go on meanwhile. Nothing from step 5 on goes ahead until the setup is complete: no tag, approval, re-run or publication, also when you resume a release that is under way.

If `git status` shows changes, they aren't part of the release. Do steps 3 and 4 in a new worktree: `git worktree add <folder> origin/main`.

An open version PR, or a newer version without a published release, means a release is under way. Go on from the step it reached:

| What you saw | Go to |
|---|---|
| An open PR from `release/X.Y.Z` | 4, from noting the PR's head |
| Main names a version that has no tag | 5. Find the merge with `gh pr list --state merged --head release/X.Y.Z --json number,mergeCommit` |
| A run for the tag waits or runs | 6 |
| That run failed | 7 |
| A draft release whose title doesn't start with `Withdrawn:` | 8 |
| A published release that nobody has updated to yet | 10 |

For a tag that is already pushed, `<sha>` is the version PR's merge, from `gh pr list --state merged --head release/X.Y.Z --json number,mergeCommit`. `git rev-parse 'vX.Y.Z^{commit}'` must print that SHA. Otherwise the tag is on the wrong commit: see step 6. If there's no such PR, ask the owner which merge set the version. A withdrawn release isn't under way, even though main still names its version: start at step 2 with a higher version. If the owner asks for a higher version than a release under way, leave the older tag as it is and start at step 2.

Done when you can tell the owner main's version, any open version PR, the newest tag and release, any run in progress, and what the setup lacks.

## 2. Choose the version

Propose the next version, usually the newest tag plus one in the last number, and ask the owner. The version must be:

- **Three numbers**, like `0.4.0`, without `v` or a suffix. The workflow builds no pre-releases.
- **Higher than every copy that should update to it.** A copy offers only a release that is higher than its own version, number by number. A build from `main` reports main's version.
- **New**: `git ls-remote --tags origin vX.Y.Z` prints nothing. If a branch `release/X.Y.Z` exists, shown by `git ls-remote --heads origin release/X.Y.Z` or `git branch --list release/X.Y.Z`, resume its open PR. If it has no PR, `git switch release/X.Y.Z`. If `git log --oneline origin/main..HEAD` then shows only `Set the version to X.Y.Z`, go on from step 3's checks. If its PR is closed, or it holds other commits, ask the owner whether to delete the old branches or to take another version. To delete them, on yes:

  ```bash
  git switch --detach origin/main
  git push origin --delete release/X.Y.Z
  git branch -D release/X.Y.Z
  ```

  Git won't delete the branch that is checked out, so the first command leaves it.

`set-version.sh` checks only the format, so you check the rest.

Every release from 0.0.1 on checks for updates. To try the updater, the owner installs the previous release by hand, then updates it to this one from the banner in step 10.

Done when the owner has named X.Y.Z and it passes all three.

## 3. Set the version

```bash
git switch -c release/X.Y.Z origin/main
bash scripts/set-version.sh X.Y.Z
git status --short
npx vitest run src/server/core/version-sync.test.ts
cargo metadata --locked --format-version 1 --manifest-path src-tauri/Cargo.toml > /dev/null
npm run check
```

- `git status` lists exactly 8 files: `package.json`, `package-lock.json`, `src-tauri/app/tauri.conf.json`, `src-tauri/Cargo.lock` and the `Cargo.toml` of `app`, `protocol`, `supervisor` and `vault-key`.
- If `node_modules` is missing, run `npm ci --ignore-scripts --strict-peer-deps` first.
- `cargo metadata --locked` checks the lock file without a build. If Cargo isn't installed, skip it and say so in the PR.

Commit those files with `git add -u` and the message `Set the version to X.Y.Z`. On a branch that already holds that commit, run only the checks. Done when all three passed and `git diff --name-only origin/main...HEAD` lists exactly the 8 files.

## 4. Merge the version PR

Title the PR `Release: Set the version to X.Y.Z`. Fill in [the PR template](../../PULL_REQUEST_TEMPLATE.md) and keep its headings and comments:

- **What changed and why**: the version is X.Y.Z, set by `bash scripts/set-version.sh X.Y.Z` in the 8 files, and nothing else changed. Why this release, in the owner's words.
- **Decisions and documentation**: the PR follows Release a version in `docs/operations.md` and ADR 0042. No document changes.
- **Evidence**: a table of each command from step 3 with its result.
- **Rollout and recovery**: none by itself. After the merge, the tag `vX.Y.Z` on the merge commit starts the Release workflow, which waits for the owner's approval and stops at a draft.

```bash
git push -u origin release/X.Y.Z
gh pr create --base main --title "Release: Set the version to X.Y.Z" --body-file <file>
```

Note the PR's head, the full SHA of the commit whose checks you watch. Write it down as `<head>`, because a shell variable is gone by the next command:

```bash
gh pr view <pr> --json headRefOid --jq .headRefOid
gh pr checks <pr> --watch
```

Every check must pass. Until the workflows start, `gh pr checks` says `no checks reported`: wait half a minute and run it again. For a failed check, `gh pr checks` links its run. Once that run has completed, read `gh run view <run> --log-failed`:
- **The version files are wrong.** Fix them in this PR. `gh pr checkout <pr>` gets its branch. Run step 3's checks before you push, then note the new `<head>`.
- **A runner or a service failed**, as in step 7. Run `gh run rerun <run> --failed`. `<head>` stays the same.
- **Main is broken.** Stop and tell the owner. The fix goes to main through its own PR, so that this one changes only the version. Once that is merged, `gh pr update-branch <pr>` merges main into this branch. Note the new `<head>` and watch its checks.

Then ask: "PR #<pr> passed every check at <head>. Merge it?" On yes:

```bash
gh pr merge <pr> --merge --match-head-commit <head>
gh pr view <pr> --json mergeCommit --jq .mergeCommit.oid
```

`--match-head-commit` refuses if the PR changed after its checks. With an empty value it checks nothing, so pass the SHA itself. This repository merges with a merge commit. Done when the PR is merged and you have the merge commit's full SHA.

## 5. Tag the merge commit

```bash
git fetch origin
git merge-base --is-ancestor <sha> origin/main && echo "on main"
git show <sha>:package.json | grep -m1 '"version"'
git show <sha>:src-tauri/app/tauri.conf.json | grep -m1 '"version"'
```

Tag that SHA once these commands show that it is on main and that both files name X.Y.Z. Use the SHA, because `main` may have moved on since the merge.

Ask: "Push the tag vX.Y.Z on <sha>, the merge of PR #<pr>? That starts the Release workflow." On yes:

```bash
git tag vX.Y.Z <sha>
git push origin vX.Y.Z
gh run list --workflow release.yml --commit <sha> --limit 1
```

The run appears a few seconds after the push. Done when a run for `<sha>` is listed. Note its id and URL.

## 6. The owner approves

```bash
gh run view <run> --json headSha --jq .headSha
gh api 'repos/{owner}/{repo}/actions/runs/<run>/pending_deployments' --jq '[.[].environment.name]'
```

The run must build the merge: its `headSha` is `<sha>`. If it isn't, the tag is on the wrong commit. See below, and tell the owner not to approve the run, because the approval would sign that commit.

`verify` takes about a minute. It checks that the tag names the version in `package.json`, that the version files agree, and `npm run check`. It doesn't check that the tag is on main. If it fails, nothing was signed. Read `gh run view <run> --log-failed`.

Then the three package jobs wait for the `release` environment. `pending_deployments` prints `[]` while `verify` runs, and `["release"]` once the run waits. Tell the owner: open the run's URL, choose **Review deployments**, tick **release**, and choose **Approve and deploy**. One approval starts all three. Only the package jobs use the environment. Done when they run or have run.

**A tag on the wrong commit.** Ask the owner whether to move the tag to the version's merge on main, or to leave it and take the next version from step 2. Either way, cancel its run first. Until it ends, a new run for the same tag waits behind it. To move the tag, on yes:

```bash
gh run cancel <run>
git push origin --delete vX.Y.Z
git tag -d vX.Y.Z
```

Then tag the merge from step 5. A tag ruleset may refuse the deletion. Then take the next version.

## 7. Watch the run

```bash
gh run view <run> --json status,conclusion,jobs --jq '{status, conclusion, jobs: [.jobs[] | .name + ": " + .status + " " + .conclusion]}'
```

Each package takes about 10 minutes. Then each system proves the update: it installs an old build of the same commit, updates it to the new package, and refuses a damaged one. Last, `draft` makes the draft release. All three systems must pass, because a release can't leave one out.

When a job fails or is cancelled, `gh run view <run>` lists the reasons under ANNOTATIONS at once. `--log-failed` adds the failed steps, but only once the run's `status` is `completed`, because the other jobs go on after one fails.

- **The runner or a service failed, not the release.** It says `The job was not acquired by Runner of type hosted even after multiple attempts`, or on macOS `hdiutil: create failed - Resource busy`. Or a download, a package registry or GitHub timed out or answered with a 5xx error. Tell the owner. Once the run's `status` is `completed`, run `gh run rerun <run> --failed`. It runs the failed and cancelled jobs and the ones after them again. If a package job is among them, it waits for approval again: go back to step 6. Otherwise stay here. If a job fails the same way again, wait an hour and re-run. Keep the tag and the run while it repeats: GitHub allows re-runs for 30 days after the run started, and only after that does the release need the next version.
- **`draft` failed after it made the draft.** `gh release view vX.Y.Z` shows a draft, perhaps without `latest.json`. Delete it before a re-run, so that only one release has the tag. Ask the owner, delete the draft with `gh release delete vX.Y.Z --yes`, which keeps the tag, and re-run as above.
- **A check, a build or the proof failed because of the code or the workflow**, as its log shows. That is a fault in this commit. Show the owner the failed step. Fix it on main through a normal PR, then release the next version from step 2. The tag stays, without a release.

Done when every job succeeded.

## 8. Check the draft

```bash
gh release view vX.Y.Z --json isDraft,isPrerelease,assets --jq '{isDraft, isPrerelease, assets: [.assets[].name]}'
gh release view vX.Y.Z
```

It's a draft, not a pre-release, with 9 files:
- `software-factory_X.Y.Z_linux_x64.AppImage`, `…_windows_x64.exe` and `…_macos_arm64.app.tar.gz`, each with its `.sig`
- `…_macos_arm64.dmg`
- `SHA256SUMS` and `latest.json`

Help the owner edit the notes on GitHub. Say what changed for them. Say whether the artifact branch format changed, because installations that share an artifact branch must then update together. They can download a package from the draft to try it. Done when the draft has all 9 files and the owner has read the notes.

If the owner rejects the draft, for example because a package fails, it isn't published. Ask the owner, then mark it, so that no later session takes it for a release under way:

```bash
gh release edit vX.Y.Z --title "Withdrawn: Software Factory X.Y.Z"
```

Fix the cause on main and release the next version from step 2.

## 9. Publish

```bash
gh release view --json tagName --jq .tagName
```

Without a tag, `gh release view` reads the release marked **Latest**, the one whose `latest.json` installed copies read. Before the first release it says `release not found`. On any other error, stop and try again. If the latest is higher than vX.Y.Z, stop and tell the owner, and offer to mark the draft as in step 8. `--latest` would point `latest.json` back at X.Y.Z, and copies would stop being offered the newer release.

Otherwise ask: "Publish vX.Y.Z as the latest release? Installed copies will offer it within a day, or at **Check for updates**." On yes:

```bash
gh release edit vX.Y.Z --draft=false --latest
curl -fsSL https://github.com/arolariu/software-factory/releases/latest/download/latest.json | grep -m1 '"version"'
```

Installed copies read that `latest.json`, and don't see drafts or pre-releases. While no release is published, `curl` fails with a 404. Done when it names X.Y.Z, which can take a minute.

## 10. Update an installed copy

If no earlier release was published, this is the first. The owner installs X.Y.Z by hand from the release page, as in [Install, update or remove the app](../../../docs/operations.md#install-update-or-remove-the-app), and **Check for updates** says `Up to date (X.Y.Z).` The banner gets its first try with the next release.

Otherwise, with a copy of the previous release:

- **Desktop**: **Check for updates** in the command palette says `Version X.Y.Z is available.`, and the banner says `Version X.Y.Z is available. You have <old>.` **Download & install** restarts the app as X.Y.Z, with the same data and sign-in. **Settings → Desktop** shows the version.
- **Web checkout**: stop the server, run `bash scripts/update.sh vX.Y.Z`, and start the server.
- **Container**: the banner has no button. Build the new version from the tag.

`Up to date (<version>).` means the copy is at or above the release. `Could not check for updates. Try again later.` means it couldn't read `latest.json`, because nothing is published or GitHub can't be reached. The server then logs `UPDATE_CHECK_FAILED` with a reason.

**An update from the previous release** in [Try the app by hand](../../../docs/operations.md#try-the-app-by-hand) lists what else to try on each system. Done when the owner reports a copy that runs X.Y.Z. Then sum up the version, PR, merge commit, tag, run and release.

## Withdraw a release

If a published release breaks something, ask the owner, then:

```bash
gh release edit vX.Y.Z --draft=true --title "Withdrawn: Software Factory X.Y.Z"
curl -fsSL https://github.com/arolariu/software-factory/releases/latest/download/latest.json | grep -m1 '"version"'
```

The title marks the draft, so that nobody resumes and publishes it again. `latest.json` now names the newest release that is still published, and `curl` fails with a 404 if none is. Tell the owner what that changes:
- A copy stops offering X.Y.Z at its next check, within a day or at **Check for updates**. Until then, a web checkout's command can still install it, because the tag stays.
- If no release is left, those checks fail, and copies offer X.Y.Z until their server restarts.
- Copies that already updated stay updated.

Fix the cause on main, and release a higher version from step 2 with a new tag.
