#!/usr/bin/env bash
set -euo pipefail

[[ ${GITHUB_REF:-} == refs/heads/main && $(git branch --show-current) == main ]]
case "$1" in 1|8453) ;; *) exit 1 ;; esac
dir="data/delegations/$1"
git add -- "$dir"
if ! git diff --cached --quiet -- "$dir"; then
  git commit -m "Refresh Snapshot delegations on chain $1" -- "$dir"
fi
verified=$(git rev-parse HEAD)

# The other chain may publish first. Rebase unrelated commits, never replace
# a newer scan or accept a merge that changed the verified files.
for attempt in 1 2 3; do
  if git push origin HEAD:main; then break; fi
  if [ "$attempt" -eq 3 ]; then exit 1; fi
  sleep $((attempt * 10))
  git pull --rebase origin main
  git diff --exit-code "$verified" HEAD -- "$dir"
done
git fetch origin main
git diff --exit-code "$verified" FETCH_HEAD -- "$dir"
pnpm tsx script/indexer/delegators.ts "$1" --check-since "$(($(date +%s) - 7200))"
