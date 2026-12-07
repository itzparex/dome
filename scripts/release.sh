#!/usr/bin/env bash
# Ship a DOME version: bump PR -> merge on green -> tag -> wait for the Release build -> publish it as latest.
# Usage: bash scripts/release.sh 0.0.6 "what this version fixes"
# Edits only the version lines: a Windows `npm version` / relock reformats package.json and drops @emnapi entries.
set -euo pipefail
v="$1"; notes="${2:-DOME $v}"
cd "$(git rev-parse --show-toplevel)"
git fetch -q origin && git checkout -q -b "chore/v$v" origin/main
old=$(node -p "require('./package.json').version")
node -e '
const fs = require("fs"), [o, n] = process.argv.slice(1)
const pj = fs.readFileSync("package.json", "utf8").replace(`"version": "${o}"`, `"version": "${n}"`)
fs.writeFileSync("package.json", pj)
const lock = fs.readFileSync("package-lock.json", "utf8").split("\n")
for (const i of [2, 8]) lock[i] = lock[i].replace(`"version": "${o}"`, `"version": "${n}"`) // root + packages[""]
fs.writeFileSync("package-lock.json", lock.join("\n"))
' "$old" "$v"
test "$(git diff --numstat | awk '{a+=$1} END {print a}')" = 3 || { echo "bump touched more than the 3 version lines"; exit 1; }
git commit -qam "chore: DOME $v

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
git push -q -u origin "chore/v$v"
pr=$(gh pr create --title "chore: DOME $v" --body "$notes

🤖 Generated with [Claude Code](https://claude.com/claude-code)" | grep -o '[0-9]*$')
bash ~/.claude/scripts/merge-on-green.sh "$pr"
test "$(gh pr view "$pr" --json state --jq .state)" = MERGED || { echo "PR $pr not merged"; exit 1; }
git checkout -q main && git pull -q
git tag "v$v" && git push -q origin "v$v"
run=""
for _ in $(seq 30); do # the tag's run can take a minute to appear
  run=$(gh run list --workflow release.yml --branch "v$v" --limit 1 --json databaseId --jq '.[0].databaseId // empty')
  [ -n "$run" ] && break; sleep 10
done
test -n "$run" || { echo "no Release run for v$v"; exit 1; }
gh run watch "$run" --exit-status >/dev/null
gh release edit "v$v" --draft=false --latest
gh release list --limit 1
