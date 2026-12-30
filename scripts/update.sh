#!/usr/bin/env bash
# Updates a web checkout to a release. The checkout ends entirely on the new version or entirely on the old one,
# even if the install or the build fails.
# Usage: bash scripts/update.sh v<x.y.z>
# Stop the server first and start it again afterwards. `data/` is never touched.
set -euo pipefail

fail() {
  printf 'Update failed: %s\n' "$1" >&2
  exit 1
}

# True when version $1 is higher than version $2, both strict x.y.z.
is_newer() {
  local -a new=(${1//./ }) old=(${2//./ })
  local i
  for i in 0 1 2; do
    if (( new[i] > old[i] )); then return 0; fi
    if (( new[i] < old[i] )); then return 1; fi
  done
  return 1
}

repo=
scratch=
tag=
target=
swapping=0
finished=0

# True when the checkout is on the release, whatever Git said about getting there.
moved() {
  [[ -n $target && $(git -C "$repo" rev-parse --verify --quiet HEAD 2> /dev/null || true) == "$target" ]]
}

# Puts the old node_modules and dist back, and takes the new ones back to the staging folder, whatever was done.
restore() {
  local name
  for name in dist node_modules; do
    if [[ ! -e $scratch/new/$name && -e $repo/$name ]]; then mv -- "$repo/$name" "$scratch/new/$name"; fi
    if [[ -e $scratch/old/$name ]]; then mv -- "$scratch/old/$name" "$repo/$name"; fi
  done
}

cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n $scratch && -d $scratch ]]; then
    if [[ $swapping == 1 && $finished == 0 ]]; then
      # Stopped after the checkout moved, but before the script noted it: the release is whole, so it stays.
      if moved; then
        finished=1
        rm -rf -- "$scratch/old" || true
        printf 'The update was interrupted, but the checkout was already on %s with its install and build, so it stays there.\n' "$tag" >&2
      else
        restore || true
      fi
    fi
    git -C "$repo" worktree remove --force "$scratch/new" > /dev/null 2>&1 || true
    if [[ -z $(ls -A "$scratch/old" 2> /dev/null || true) ]]; then
      rm -rf -- "$scratch"
    else
      printf 'Your previous node_modules and dist could not be put back. They are in %s/old.\n' "$scratch" >&2
    fi
    git -C "$repo" worktree prune > /dev/null 2>&1 || true
  fi
  exit "$status"
}

main() {
  tag=${1:-}
  [[ $# -eq 1 && $tag =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] ||
    fail 'Say which release to install, like: bash scripts/update.sh v0.4.0'
  local version=${tag#v}

  repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel) ||
    fail 'This is not a Git checkout.'
  cd -- "$repo"
  git remote get-url origin > /dev/null 2>&1 ||
    fail 'This checkout has no "origin" remote to fetch a release from.'
  git ls-remote --exit-code --tags origin "refs/tags/$tag" > /dev/null 2>&1 ||
    fail "Release $tag was not found on origin, or origin could not be reached."
  git fetch --quiet origin "refs/tags/$tag:refs/tags/$tag" ||
    fail "Could not fetch $tag from origin. A tag of that name here may point somewhere else."

  local head
  target=$(git rev-parse --verify --quiet "refs/tags/$tag^{commit}") || fail "$tag is not a commit."
  head=$(git rev-parse --verify HEAD)
  if [[ $head == "$target" ]]; then
    echo "Already on $tag. Nothing to do."
    return 0
  fi

  [[ -z $(git status --porcelain) ]] ||
    fail 'This checkout has local changes, or new files that are not ignored. Commit, stash or remove them first.'
  local current
  current=$(node -p 'JSON.parse(require("node:fs").readFileSync("package.json", "utf8")).version') ||
    fail 'Could not read the version in package.json.'
  [[ $current =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] ||
    fail "The version in package.json is '$current', not three numbers."
  is_newer "$version" "$current" ||
    fail "$tag is not newer than this checkout's version $current. Updating only moves forward."
  git merge-base --is-ancestor HEAD "$target" ||
    fail "This checkout has commits that $tag doesn't contain. Updating only moves forward and never discards your work."

  # Next to the checkout, so that the finished folders can be renamed into it.
  scratch=$(mktemp -d "$repo.update-XXXXXX") || fail "Could not make a folder next to $repo to prepare the update in."
  trap cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  git worktree add --quiet --detach "$scratch/new" "$target" || fail "Could not prepare $tag next to the checkout."
  echo "Installing and building $tag. This can take a few minutes."
  (
    cd -- "$scratch/new" || exit 1
    npm ci --include=dev --ignore-scripts --strict-peer-deps || exit 1
    if [[ -f scripts/prepare-model.mjs && -z ${SF_BUILD_MODEL_DIR+x} ]]; then
      # An earlier updater installed only dist and node_modules, not the source cache.
      local model="$repo/.models/granite"
      if [[ ! -e $model && ! -L $model ]]; then model="$repo/dist/server/models/granite"; fi
      npm run model:prepare -- --from "$model" || exit 1
    fi
    npm run build || exit 1
    npm prune --omit=dev --offline --ignore-scripts --strict-peer-deps --no-audit --no-fund || exit 1
    node scripts/verify-parser-runtime.mjs dist
  ) ||
    fail "Installing or building $tag failed, so nothing was changed. The output is above."
  [[ -d $scratch/new/node_modules && -d $scratch/new/dist ]] ||
    fail "Building $tag left no node_modules or dist, so nothing was changed."

  mkdir -- "$scratch/old"
  swapping=1
  local name
  for name in node_modules dist; do
    if [[ -e $repo/$name ]]; then mv -- "$repo/$name" "$scratch/old/$name"; fi
    mv -- "$scratch/new/$name" "$repo/$name"
  done

  local branch
  branch=$(git symbolic-ref --quiet --short HEAD || true)
  # A hook that fails makes Git fail too, even after HEAD has moved. Then the release is in place.
  if [[ -n $branch ]]; then
    git merge --quiet --ff-only "$target" || moved || fail "Could not move $branch to $tag, so nothing was changed."
  else
    git checkout --quiet --detach "$target" || moved || fail "Could not move the checkout to $tag, so nothing was changed."
  fi
  finished=1
  rm -rf -- "$scratch/old" || true
  printf 'Updated to %s.\n' "$tag"
  echo 'Start the server again. Your data upgrades by itself at the next start, after a backup.'
}

main "$@"; exit $?