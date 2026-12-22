#!/usr/bin/env bash
# One line per open pull request: number, branch, head, checks, merge state, and the last review verdict
# with whether it covers the current head.   pr-status.sh [number...]   (needs gh; REST only)
# The repository is public, so only a comment by its owner, a member or a collaborator counts as a verdict.
set -uo pipefail
R="repos/$(git remote get-url origin | sed -E 's#.*[/:]([^/]+/[^/]+)$#\1#; s#\.git$##')"
nums=("$@"); [ $# -gt 0 ] || mapfile -t nums < <(gh api "$R/pulls?state=open&per_page=100" --jq '.[].number')
one() {
  local n=$1 j sha checks v
  j=$(gh api "$R/pulls/$n" --jq '[.head.sha,.head.ref,.mergeable_state,(.merged_at//"" )]|join("|")') || { echo "#$n unreadable"; return; }
  IFS='|' read -r sha ref state merged <<<"$j"
  checks=$(gh api "$R/commits/$sha/check-runs?per_page=100" --jq '[.check_runs[]|{n:.name,c:(.conclusion//"running")}] as $a | ([$a[]|select(.c=="success" or .c=="skipped" or .c=="neutral")]|length|tostring) + "/" + ($a|length|tostring) + ([$a[]|select(.c!="success" and .c!="skipped" and .c!="neutral")|" \(.n)=\(.c)"]|join(""))')
  # One line per verdict, oldest first over every page: the first full commit it names, then its words.
  v=$(gh api --paginate "$R/issues/$n/comments?per_page=100" --jq '.[]|select(.author_association|IN("OWNER","MEMBER","COLLABORATOR"))|.body|select(startswith("**Verdict:"))|(([scan("[0-9a-f]{40}")]|first)//"none")+" "+(capture("Verdict: *(?<v>[A-Z ]+)").v)') || v="none UNREADABLE"
  v=$(tail -n 1 <<<"$v")
  if [ -z "$v" ]; then v="no review"; elif [ "${v%% *}" = "$sha" ]; then v="${v#* } at head"; else v="${v#* } at an OLDER head"; fi
  echo "#$n ${merged:+MERGED }$ref ${sha:0:8} checks $checks ($state) | $v"
}
for n in "${nums[@]}"; do one "$n" & done | sort -t'#' -k2 -n
wait
