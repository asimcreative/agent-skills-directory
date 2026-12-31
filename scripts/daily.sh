#!/usr/bin/env bash
# Daily job: crawl for 55 minutes, build, deploy gh-pages, commit the crawl state on main and push main.
# Prints one summary line. Details go to .daily/<date>.log (not in git).
# CRAWL_MINUTES and CRAWL_REQUESTS override the crawl limits (55 minutes, 550 code searches), for a quick test.
# Safe to rerun: a lock stops two runs at once, the crawl resumes from data/state.json, the deploy replaces gh-pages
# whole or not at all, and the state commit is made only when the state changed.
# If the network drops: the crawler stops early and saves its state and listings; a failed push changes nothing on
# GitHub, and the local state commit is pushed by the next run.
set -uo pipefail
cd "$(dirname "$0")/.."
DATE="$(date +%F)"
mkdir -p .daily
LOG=".daily/$DATE.log"
LOCK=".daily/lock"

if ! mkdir "$LOCK" 2>/dev/null; then
  if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +240 2>/dev/null)" ]; then
    rm -rf "$LOCK" && mkdir "$LOCK"
  else
    echo "$DATE skipped: another daily run is still going (remove .daily/lock if it is stale)"
    exit 0
  fi
fi
trap 'rm -rf "$LOCK"' EXIT
exec 3>&1 >>"$LOG" 2>&1
echo "=== $(date '+%F %T') daily run"

HAS_ORIGIN=0
git remote get-url origin >/dev/null 2>&1 && HAS_ORIGIN=1

# 1. Restore the listings from gh-pages when the local store is missing (new machine or fresh clone).
if [ ! -s data/listings.jsonl ]; then
  REF=""
  if [ "$HAS_ORIGIN" = 1 ] && git fetch --quiet origin gh-pages 2>/dev/null; then REF=FETCH_HEAD
  elif git rev-parse --verify --quiet refs/heads/gh-pages >/dev/null; then REF=refs/heads/gh-pages; fi
  if [ -n "$REF" ]; then
    TMP="$(mktemp -d)"
    git archive "$REF" data/shards | tar -x -C "$TMP" && node scripts/build.mjs --import "$TMP/data/shards"
    rm -rf "$TMP"
  fi
fi

# 2. Crawl. It saves on its own, also when it stops early.
node scripts/crawl.mjs --minutes "${CRAWL_MINUTES:-55}" --max-requests "${CRAWL_REQUESTS:-550}" --quiet
CRAWL_RC=$?
CRAWL="crawl ok"
[ "$CRAWL_RC" = 0 ] || CRAWL="crawl failed (exit $CRAWL_RC)"
RUN="$(node -e 'try{const s=require("./data/state.json");const r=s.runs[s.runs.length-1]||{};console.log(`+${r.added||0} new, ${(r.total||0).toLocaleString("en-US")} listings, ${r.search||0} searches, ${r.graphql||0} graphql, ${r.minutes||0} min${r.network_stop?", stopped early: network":""}`)}catch(e){console.log("no run recorded")}')"

# 3. Build, check and deploy (deploy.sh does all three and pushes nothing if a step fails).
DEPLOY="deploy failed"
if [ -s data/listings.jsonl ] && OUT="$(bash scripts/deploy.sh)"; then
  echo "$OUT"
  case "$OUT" in *"dry run"*) DEPLOY="deploy dry run (no origin)";; *) DEPLOY="deployed";; esac
  DEPLOY="$DEPLOY: $(echo "$OUT" | tail -1 | sed 's/.*: Update index: //')"
elif [ ! -s data/listings.jsonl ]; then
  DEPLOY="deploy skipped: no listings"
fi

# 4. Commit the crawl state on main and push main.
MAIN="main unchanged"
BRANCH="$(git symbolic-ref --short HEAD 2>/dev/null || echo '')"
if [ "$BRANCH" != "main" ]; then
  MAIN="state not committed: checked out branch is '$BRANCH', not main"
else
  if ! git diff --quiet -- data/state.json || ! git ls-files --error-unmatch data/state.json >/dev/null 2>&1; then
    git add data/state.json
    git -c user.name=asimcreative -c user.email=aasim.creative@gmail.com -c commit.gpgsign=false commit --quiet -m "chore: crawl state $DATE" -- data/state.json && MAIN="state committed"
  fi
  if [ "$HAS_ORIGIN" = 1 ]; then
    if git push --quiet origin main; then MAIN="$MAIN, main pushed"; else MAIN="$MAIN, main push failed (next run retries)"; fi
  else
    MAIN="$MAIN, no origin"
  fi
fi

LINE="$DATE $CRAWL: $RUN | $DEPLOY | $MAIN"
echo "$LINE"
echo "$LINE" >&3
case "$DEPLOY" in deploy\ failed*) exit 1;; esac
[ "$CRAWL_RC" = 0 ] || exit 1
exit 0
