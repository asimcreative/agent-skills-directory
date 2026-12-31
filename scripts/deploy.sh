#!/usr/bin/env bash
# Builds the site into _site, checks it, and publishes it as a single-commit orphan branch gh-pages.
# The old gh-pages commit is replaced (force push), so the published data never piles up in git history.
# Pushes only when an `origin` remote exists; otherwise it prints what it would push.
# Nothing is pushed unless the build and the checks pass, and a push either lands whole or not at all.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
OUT="$ROOT/_site"

node scripts/build.mjs --out "$OUT"
node scripts/validate.mjs --site "$OUT"

read -r COUNT REPOS UPDATED < <(node -e 'const m=require(process.argv[1]);console.log(m.count.toLocaleString("en-US"),m.repos.toLocaleString("en-US"),m.updated||new Date().toISOString().slice(0,10))' "$OUT/data/meta.json")
MSG="Update index: $COUNT skills from $REPOS repos ($UPDATED)"

# Commit _site as a tree with its own temporary index, so the working tree and index of main are not touched.
TMPDIR_IDX="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_IDX"' EXIT
TREE="$(cd "$OUT" && GIT_INDEX_FILE="$TMPDIR_IDX/index" git --git-dir="$ROOT/.git" --work-tree=. -c core.autocrlf=false -c core.safecrlf=false add --all --force . && GIT_INDEX_FILE="$TMPDIR_IDX/index" git --git-dir="$ROOT/.git" write-tree)"
COMMIT="$(git -c user.name=asimcreative -c user.email=aasim.creative@gmail.com -c commit.gpgsign=false commit-tree "$TREE" -m "$MSG")"
git update-ref refs/heads/gh-pages "$COMMIT"
git reflog expire --expire=now refs/heads/gh-pages 2>/dev/null || true

FILES="$(git ls-tree -r --name-only "$COMMIT" | wc -l | tr -d ' ')"
SIZE="$(du -sh "$OUT" | cut -f1)"
if git remote get-url origin >/dev/null 2>&1; then
  git push --force --quiet origin gh-pages:gh-pages
  echo "deployed gh-pages $COMMIT ($FILES files, $SIZE): $MSG"
else
  echo "dry run (no origin remote): would force-push gh-pages $COMMIT ($FILES files, $SIZE): $MSG"
fi
