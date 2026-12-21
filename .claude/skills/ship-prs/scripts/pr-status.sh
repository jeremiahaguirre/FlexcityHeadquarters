#!/usr/bin/env bash
# One line per open pull request: number, branch, head, checks, merge state, and the last review verdict
# with whether it covers the current head.   pr-status.sh [number...]   (needs gh; REST only)
set -uo pipefail
R="repos/$(git remote get-url origin | sed -E 's#.*[/:]([^/]+/[^/]+)$#\1#; s#\.git$##')"
nums=("$@"); [ $# -gt 0 ] || mapfile -t nums < <(gh api "$R/pulls?state=open&per_page=100" --jq '.[].number')
one() {
  local n=$1 j sha checks v
  j=$(gh api "$R/pulls/$n" --jq '[.head.sha,.head.ref,.mergeable_state,(.merged_at//"" )]|join("|")') || { echo "#$n unreadable"; return; }
  IFS='|' read -r sha ref state merged <<<"$j"
  checks=$(gh api "$R/commits/$sha/check-runs?per_page=100" --jq '[.check_runs[]|{n:.name,c:(.conclusion//"running")}] as $a | ([$a[]|select(.c=="success" or .c=="skipped" or .c=="neutral")]|length|tostring) + "/" + ($a|length|tostring) + ([$a[]|select(.c!="success" and .c!="skipped" and .c!="neutral")|" \(.n)=\(.c)"]|join(""))')
  v=$(gh api "$R/issues/$n/comments?per_page=100" --jq '[.[]|select(.body|test("Verdict:"))]|last|if .==null then "no review" else ((.body|capture("Verdict: *(?<v>[A-Z ]+)").v)+(if (.body|contains("'"${sha:0:8}"'")) then " at head" else " at an OLDER head" end)) end')
  echo "#$n ${merged:+MERGED }$ref ${sha:0:8} checks $checks ($state) | $v"
}
for n in "${nums[@]}"; do one "$n" & done | sort -t'#' -k2 -n
wait
