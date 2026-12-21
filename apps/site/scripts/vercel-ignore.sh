#!/usr/bin/env bash
# Vercel "Ignored Build Step" for the site (vercel.json ignoreCommand). Exit 0 skips the build, 1 builds.
# Vercel runs it in apps/site, the project's Root Directory. When it can't tell, it builds.
#
# What counts as a change: apps/site, or the root package.json or package-lock.json (the site's
# dependencies are installed from the root lockfile).
#   production (main): build when any of those changed since the last production deploy
#                      (VERCEL_GIT_PREVIOUS_SHA), as before.
#   preview:           only main, site/**, marketing/**, deps/** and dependabot/** get deployments at
#                      all (vercel.json git.deploymentEnabled); every other branch, merge/stack-*
#                      included, creates none. For those allowed, a preview builds only when the
#                      branch changes those paths compared with its merge base with main, so a new
#                      branch that never touches the site doesn't build. merge/stack-* is also
#                      skipped here, as a fallback.
# A skipped build still counts as a deployment on Vercel (see the PR that added this): only
# git.deploymentEnabled avoids the deployment altogether.
set -u
export GIT_TERMINAL_PROMPT=0   # a fetch never waits for credentials

PATHS=(. ../../package.json ../../package-lock.json)
ref="${VERCEL_GIT_COMMIT_REF:-}"
env="${VERCEL_ENV:-}"

# changed_since <commit>: 0 = nothing relevant changed, 1 = changed, 2 = can't tell.
changed_since() {
  [ -n "$1" ] && git cat-file -e "$1^{commit}" 2>/dev/null || return 2
  git diff --quiet "$1" HEAD -- "${PATHS[@]}" 2>/dev/null
  local rc=$?
  [ "$rc" -le 1 ] && return "$rc" || return 2
}

decide() { # decide <what> <status>
  case "$2" in
    0) echo "vercel-ignore: no change to the site or the root lockfile since $1: skipping the build"; exit 0 ;;
    1) echo "vercel-ignore: the site or the root lockfile changed since $1: building"; exit 1 ;;
  esac
}

if [ "$env" = production ]; then
  changed_since "${VERCEL_GIT_PREVIOUS_SHA:-}"; decide "the last production deploy" $?
  echo "vercel-ignore: no usable previous production commit: building"; exit 1
fi

if [ "$env" != preview ]; then
  echo "vercel-ignore: VERCEL_ENV is '${env}', not production or preview: building"; exit 1
fi

case "$ref" in
  merge/stack-*) echo "vercel-ignore: $ref is a CI-only stack branch: skipping the preview build"; exit 0 ;;
esac

# The merge base with main: from a local origin/main or main if the clone has one, else fetched. A
# base equal to HEAD is "can't tell": in a shallow clone it means the branch was compared with itself.
merge_base() { # merge_base <commit>: prints the merge base with HEAD, or nothing
  local b; b=$(git merge-base HEAD "$1" 2>/dev/null) || return 0
  [ "$b" = "$(git rev-parse HEAD)" ] || printf '%s' "$b"
}
base=""
for m in refs/remotes/origin/main refs/heads/main; do
  base=$(merge_base "$m"); [ -n "$base" ] && break
done
# Both fetches name their branch: a bare fetch only updates what the clone was made with, which in a
# single-branch clone is this branch itself.
if [ -z "$base" ] && git fetch --quiet --no-tags --depth=200 -- origin +refs/heads/main:refs/remotes/origin/main 2>/dev/null; then
  base=$(merge_base refs/remotes/origin/main)
  if [ -z "$base" ] && [ -n "$ref" ]; then
    git fetch --quiet --no-tags --deepen=200 -- origin "refs/heads/$ref" 2>/dev/null
    base=$(merge_base refs/remotes/origin/main)
  fi
fi
changed_since "$base"; decide "the merge base with main" $?

# No merge base: compare with this branch's last deploy, as before.
changed_since "${VERCEL_GIT_PREVIOUS_SHA:-}"; decide "this branch's last deploy" $?
echo "vercel-ignore: no merge base with main and no previous deploy to compare with: building"
exit 1
