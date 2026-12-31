#!/usr/bin/env node
// Finds public SKILL.md files on GitHub and stores their metadata (never their text) in data/listings.jsonl.
// It uses the signed-in GitHub CLI (`gh api`), so no token is read, printed or stored here.
//
// Usage: node scripts/crawl.mjs [--max-requests 300] [--minutes 30] [--max-graphql 1500] [--refresh 0] [--quiet]
//   --max-requests  code search requests this run (code search allows about 10 a minute)
//   --minutes       stop after this many minutes, then save
//   --max-graphql   GraphQL requests this run (each one reads up to 40 files plus their repositories)
//   --refresh N     before searching, re-read the N listings fetched longest ago (drops deleted, archived or forked ones)
//   --fresh         allow starting with an empty listings file although state.json has earlier runs
//
// How the search is split: code search returns at most 1,000 results per query, so the crawler searches
// `filename:SKILL.md size:LO..HI` and cuts any byte range with more than 1,000 hits into smaller ranges, depth first.
// A single byte size that still has more than 1,000 hits is searched again later with path: variants.
// The queue lives in data/state.json, so the next run carries on where this one stopped.
// Listings are kept in data/listings.jsonl (not in git); build the site with scripts/build.mjs afterwards.
// Both files are saved every 40 searches and at the end, each in one step (write, then rename), listings first.
// If the network drops, the crawler stops after a few failed searches and saves; hits it could not read are kept
// in state.json and read first next time.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { loadExclude } from './build.mjs';
import { DESC_MAX, NAME_MAX, STATE_FILE, clean, isFixture, keyOf, parseFrontMatter, readListings, safetyFlags, shortHash, today, writeAtomic, writeListings } from './lib.mjs';

const arg = (name, def) => { const i = process.argv.indexOf('--' + name); return i > 0 ? Number(process.argv[i + 1]) : def; };
const MAX_SEARCH = arg('max-requests', 300);
const MINUTES = arg('minutes', 30);
const MAX_GQL = arg('max-graphql', 1500);
const REFRESH = arg('refresh', 0);
const QUIET = process.argv.includes('--quiet');
const SIZE_MAX = 400000; // code search only indexes files under 384 KB
const SIZE_MIN = 40; // a front matter with a name and a description is at least this long

// The first pass starts with the sizes most real skills have (1-20 KB), then the rest. The queue is a stack: last in, first out.
function seed() {
  const order = [];
  for (let lo = 1000; lo < 20000; lo += 1000) order.push({ lo, hi: lo + 999, page: 1 });
  order.push({ lo: 400, hi: 999, page: 1 }, { lo: 20000, hi: SIZE_MAX, page: 1 }, { lo: SIZE_MIN, hi: 399, page: 1 });
  return order.reverse();
}
const PATH_VARIANTS = ['path:.claude/skills', 'path:skills', 'path:.agents/skills', 'path:.codex/skills', 'path:.cursor', 'path:plugins', 'path:.github/skills', 'path:src'];
const RECHECK_DAYS = 7; // a listing seen again within this many days is not re-read
const GQL_BATCH = 40;

const t0 = Date.now();
const deadline = t0 + MINUTES * 60000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => { if (!QUIET) console.log(new Date().toISOString().slice(11, 19), ...a); };

// ---------- state ----------
const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {};
state.queue ??= seed();
state.later ??= [];
state.pending ??= []; // hits found but not read yet (network trouble or budget), as { repo, path }
state.rejected ??= []; // short hashes of files skipped for good reasons (no front matter, fork, archived), so they are not read twice
state.runs ??= [];
state.totals ??= { search: 0, graphql: 0 };
const rejected = new Set(state.rejected);

const isExcluded = loadExclude();
const records = new Map();
let purged = 0;
for (const r of readListings()) {
  if (isExcluded(r.repo) || isFixture(r.repo, r.path)) { purged++; continue; }
  records.set(keyOf(r.repo, r.path), r);
}
const startCount = records.size;
if (!startCount && state.runs.length && !process.argv.includes('--fresh')) {
  console.error('data/listings.jsonl is missing or empty, but data/state.json says earlier runs happened. Restore the listings first (scripts/daily.sh does it from gh-pages), or pass --fresh to start an empty index from the saved queue.');
  process.exit(2);
}

const stats = { search: 0, graphql: 0, hits: 0, newHits: 0, added: 0, updated: 0, purged, skipped: { noFrontMatter: 0, fork: 0, archived: 0, missing: 0, excluded: 0, private: 0, fixture: 0 }, sleeps: [], errors: 0, network: false };

// ---------- gh ----------
function gh(args, input) {
  return new Promise((resolve) => {
    const p = spawn('gh', args, { windowsHide: true });
    const out = []; const err = [];
    p.on('error', (e) => resolve({ code: -1, stdout: '', stderr: String(e.message) }));
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('close', (code) => resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
    if (input !== undefined) p.stdin.end(input); else p.stdin.end();
  });
}

function splitHead(raw) {
  const i = raw.search(/\r?\n\r?\n/);
  const head = i >= 0 ? raw.slice(0, i) : raw;
  const body = i >= 0 ? raw.slice(i).trimStart() : '';
  const status = Number((head.match(/^HTTP\/[\d.]+\s+(\d+)/) || [])[1] || 0);
  const h = {};
  for (const line of head.split(/\r?\n/).slice(1)) { const m = line.match(/^([\w-]+):\s*(.*)$/); if (m) h[m[1].toLowerCase()] = m[2]; }
  return { status, h, body };
}

let searchResetAt = 0;
let searchRemaining = 10;
async function codeSearch(q, page) {
  for (let attempt = 0; attempt < 6; attempt++) {
    if (searchRemaining <= 0 && Date.now() < searchResetAt) {
      const ms = searchResetAt - Date.now() + 1000;
      stats.sleeps.push({ kind: 'primary', ms });
      log(`code search limit reached, waiting ${Math.round(ms / 1000)} s`);
      await sleep(ms);
    }
    stats.search++;
    const r = await gh(['api', '-i', '-X', 'GET', 'search/code', '-f', `q=${q}`, '-f', 'per_page=100', '-f', `page=${page}`]);
    const { status, h, body } = splitHead(r.stdout);
    if (h['x-ratelimit-remaining'] !== undefined) searchRemaining = Number(h['x-ratelimit-remaining']);
    if (h['x-ratelimit-reset'] !== undefined) searchResetAt = Number(h['x-ratelimit-reset']) * 1000;
    if (status === 200) { try { return JSON.parse(body); } catch { stats.errors++; return null; } }
    stats.errors++;
    const msg = (body.match(/"message"\s*:\s*"([^"]*)"/) || [])[1] || r.stderr.trim().slice(0, 160);
    if (status === 403 || status === 429) {
      const retry = Number(h['retry-after'] || 0) * 1000;
      const primary = searchRemaining === 0 && searchResetAt > Date.now();
      const ms = retry || (primary ? searchResetAt - Date.now() + 1000 : Math.min(300000, 60000 * 2 ** attempt));
      stats.sleeps.push({ kind: primary ? 'primary-403' : 'secondary', ms });
      log(`HTTP ${status} (${msg}), waiting ${Math.round(ms / 1000)} s`);
      if (Date.now() + ms > deadline) return null;
      await sleep(ms);
      continue;
    }
    if (status === 422) { log(`HTTP 422 for "${q}" page ${page}: ${msg}`); return { total_count: 0, items: [], invalid: true }; }
    log(`HTTP ${status || 'error'} (${msg}), retrying in 15 s`);
    if (!status && attempt >= 2) return null; // no answer at all: probably offline
    await sleep(15000);
  }
  return null;
}

let gqlRemaining = 5000;
let gqlResetAt = 0;
async function graphql(query) {
  if (gqlRemaining < 50 && Date.now() < gqlResetAt) {
    const ms = gqlResetAt - Date.now() + 1000;
    stats.sleeps.push({ kind: 'graphql', ms });
    log(`GraphQL limit low, waiting ${Math.round(ms / 1000)} s`);
    if (Date.now() + ms > deadline) return null;
    await sleep(ms);
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    stats.graphql++;
    const r = await gh(['api', 'graphql', '--input', '-'], JSON.stringify({ query }));
    let res = null;
    try { res = JSON.parse(r.stdout); } catch {}
    if (res && res.data) {
      const rl = res.data.rateLimit;
      if (rl) { gqlRemaining = rl.remaining; gqlResetAt = Date.parse(rl.resetAt); }
      return res.data;
    }
    stats.errors++;
    const msg = (res && res.message) || (res && res.errors && res.errors[0] && res.errors[0].message) || r.stderr.trim().slice(0, 160);
    const secondary = /secondary|abuse|rate limit/i.test(msg);
    const ms = secondary ? 60000 * (attempt + 1) : 5000;
    if (secondary) stats.sleeps.push({ kind: 'graphql-secondary', ms });
    log(`GraphQL error (${msg}), waiting ${Math.round(ms / 1000)} s`);
    await sleep(ms);
  }
  return null;
}

// ---------- resolve hits: repository facts + front matter + flags, in one GraphQL request per batch ----------
const gqlStr = (s) => JSON.stringify(String(s));
async function resolveBatch(hits) {
  const byRepo = new Map();
  for (const h of hits) { if (!byRepo.has(h.repo)) byRepo.set(h.repo, []); byRepo.get(h.repo).push(h); }
  const repos = [...byRepo.keys()];
  const parts = repos.map((repo, ri) => {
    const [owner, name] = repo.split('/');
    const files = byRepo.get(repo).map((h, fi) => `f${fi}: object(expression: ${gqlStr('HEAD:' + h.path)}) { ... on Blob { text isBinary } }`).join(' ');
    return `r${ri}: repository(owner: ${gqlStr(owner)}, name: ${gqlStr(name)}) { nameWithOwner isFork isArchived isPrivate stargazerCount pushedAt licenseInfo { spdxId } defaultBranchRef { name } mp: object(expression: "HEAD:.claude-plugin/marketplace.json") { __typename } ${files} }`;
  });
  const data = await graphql(`query { rateLimit { cost remaining resetAt } ${parts.join(' ')} }`);
  if (!data) return false;
  const date = today();
  repos.forEach((repo, ri) => {
    const info = data['r' + ri];
    byRepo.get(repo).forEach((h, fi) => {
      const key = keyOf(h.repo, h.path);
      const drop = (why) => { stats.skipped[why]++; if (records.delete(key)) stats.updated++; if (why !== 'missing') rejected.add(shortHash(key)); };
      if (!info) return drop('missing');
      if (info.isPrivate) return drop('private');
      if (info.isFork) return drop('fork');
      if (info.isArchived) return drop('archived');
      const blob = info['f' + fi];
      if (!blob || blob.isBinary || typeof blob.text !== 'string') return drop('missing');
      let text = blob.text;
      const fm = parseFrontMatter(text);
      const name = fm && clean(fm.name, NAME_MAX);
      const description = fm && clean(fm.description, DESC_MAX);
      const flags = safetyFlags(text);
      text = null; // the text is not kept anywhere
      if (!name || !description) return drop('noFrontMatter');
      const realRepo = info.nameWithOwner || h.repo;
      if (isExcluded(realRepo)) return drop('excluded');
      const branch = (info.defaultBranchRef && info.defaultBranchRef.name) || 'main';
      const rec = {
        name,
        description,
        repo: realRepo,
        path: h.path,
        branch,
        url: `https://github.com/${realRepo}/blob/${encodeURI(branch)}/${h.path.split('/').map(encodeURIComponent).join('/')}`,
        stars: info.stargazerCount || 0,
        license: (info.licenseInfo && info.licenseInfo.spdxId) || null,
        pushed_at: String(info.pushedAt || '').slice(0, 10) || date,
        fetched_at: date,
        flags,
        marketplace: !!info.mp,
      };
      const k2 = keyOf(realRepo, h.path);
      if (k2 !== key) records.delete(key);
      if (records.has(k2)) stats.updated++; else stats.added++;
      records.set(k2, rec);
    });
  });
  return true;
}

const pending = [];
const GQL_PARALLEL = 5; // GraphQL reads run in the background while the next code search goes out
const running = new Set();
const failed = []; // hits that could not be read this run; saved in state.pending
async function resolveWithRetry(batch) {
  if (await resolveBatch(batch)) return;
  if (batch.length <= 5) { failed.push(...batch); return; }
  // A bad path or a timeout can fail the whole batch: try the halves once.
  const half = Math.ceil(batch.length / 2);
  for (const part of [batch.slice(0, half), batch.slice(half)]) if (!(await resolveBatch(part))) failed.push(...part);
}
function pump(force) {
  while (running.size < GQL_PARALLEL && (pending.length >= GQL_BATCH || (force && pending.length))) {
    if (stats.graphql >= MAX_GQL) { log('GraphQL budget used,', pending.length, 'hits wait for the next run'); failed.push(...pending.splice(0)); return; }
    const batch = pending.splice(0, GQL_BATCH);
    const p = resolveWithRetry(batch).catch((e) => { stats.errors++; log('batch failed', e.message); }).finally(() => { running.delete(p); pump(false); });
    running.add(p);
  }
}
// Waits until at most `limit` hits wait to be read; with force, until everything is read.
async function flush(force, limit = 0) {
  pump(force);
  while (force ? pending.length || running.size : pending.length > limit) {
    if (!running.size) { pump(true); if (!running.size) break; }
    await Promise.race(running);
    pump(force);
  }
}

function queueHit(item) {
  if (!item || !item.repository || item.repository.private || item.repository.fork) { if (item && item.repository && item.repository.fork) stats.skipped.fork++; return; }
  if (!/^skill\.md$/i.test(item.name)) return;
  stats.hits++;
  const repo = item.repository.full_name;
  if (isFixture(repo, item.path)) { stats.skipped.fixture++; return; }
  const key = keyOf(repo, item.path);
  if (rejected.has(shortHash(key))) return;
  if (isExcluded(repo)) { stats.skipped.excluded++; return; }
  const have = records.get(key);
  if (have && (Date.now() - Date.parse(have.fetched_at)) / 86400000 < RECHECK_DAYS) return;
  if (pending.some((p) => p.key === key)) return;
  stats.newHits++;
  pending.push({ key, repo, path: item.path });
}

// ---------- save ----------
// Listings first, then the state: if the run dies in between, the older state only means a few searches are repeated.
function save(final) {
  writeListings([...records.values()]);
  state.rejected = [...rejected];
  const seenKeys = new Set();
  state.pending = [...pending, ...failed].filter((h) => !seenKeys.has(h.key) && seenKeys.add(h.key)).map((h) => ({ repo: h.repo, path: h.path }));
  if (final) {
    const minutes = (Date.now() - t0) / 60000;
    state.runs.push({ date: new Date().toISOString(), minutes: Math.round(minutes * 10) / 10, search: stats.search, graphql: stats.graphql, hits: stats.hits, added: stats.added, total: records.size, sleeps: stats.sleeps.length, sleep_seconds: Math.round(stats.sleeps.reduce((a, s) => a + s.ms, 0) / 1000), network_stop: stats.network });
    state.totals.search += stats.search;
    state.totals.graphql += stats.graphql;
  }
  const out = {};
  for (const k of ['queue', 'later', 'pending', 'rejected', 'runs', 'totals']) out[k] = state[k];
  writeAtomic(STATE_FILE, '{\n' + Object.entries(out).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(',\n') + '\n}\n');
}

// ---------- refresh old listings ----------
async function refresh(n) {
  const old = [...records.values()].sort((a, b) => (a.fetched_at < b.fetched_at ? -1 : 1)).slice(0, n);
  log(`refreshing ${old.length} oldest listings`);
  for (const r of old) pending.push({ key: keyOf(r.repo, r.path), repo: r.repo, path: r.path });
  await flush(true);
}

// ---------- main loop ----------
async function run() {
  log(`start: ${startCount} listings, ${state.queue.length} queued searches, ${state.later.length} later, budget ${MAX_SEARCH} searches / ${MINUTES} min`);
  for (const h of state.pending) pending.push({ key: keyOf(h.repo, h.path), repo: h.repo, path: h.path });
  if (pending.length) { log(`reading ${pending.length} hits left over from the last run`); await flush(true); }
  if (REFRESH > 0) await refresh(REFRESH);
  let sinceSave = 0;
  let offline = 0;
  while (stats.search < MAX_SEARCH && Date.now() < deadline) {
    if (!state.queue.length && state.later.length) state.queue.push(state.later.shift());
    if (!state.queue.length) { log('queue empty: every range is searched. Starting a new pass next run.'); state.queue = seed(); break; }
    const job = state.queue.pop();
    const q = `filename:SKILL.md size:${job.lo}..${job.hi}${job.extra ? ' ' + job.extra : ''}`;
    const res = await codeSearch(q, job.page);
    if (!res) {
      state.queue.push(job);
      if (Date.now() >= deadline) break;
      if (++offline >= 4) { stats.network = true; log('code search keeps failing (network down?), stopping and saving'); break; }
      continue;
    }
    offline = 0;
    const total = res.total_count || 0;
    const items = res.items || [];
    let split = false;
    if (job.page === 1 && total > 1000) {
      if (job.hi > job.lo) {
        const width = job.hi - job.lo + 1;
        const n = Math.min(width, 10);
        const step = Math.ceil(width / n);
        const kids = [];
        for (let lo = job.lo; lo <= job.hi; lo += step) kids.push({ lo, hi: Math.min(job.hi, lo + step - 1), page: 1, ...(job.extra ? { extra: job.extra } : {}) });
        for (const k of kids.reverse()) state.queue.push(k);
        split = true;
      } else if (!job.extra) {
        for (const extra of PATH_VARIANTS) state.later.push({ lo: job.lo, hi: job.hi, page: 1, extra });
      }
    }
    for (const it of items) queueHit(it);
    const lastPage = Math.min(10, Math.ceil(Math.min(total, 1000) / 100));
    if (!split && job.page < lastPage && items.length) state.queue.push({ ...job, page: job.page + 1 });
    log(`${q} p${job.page}: total ${total}${split ? ' (split)' : ''}, ${items.length} items, pending ${pending.length}, listings ${records.size}`);
    await flush(false, 400);
    if (++sinceSave >= 40) { await flush(true); save(false); sinceSave = 0; log('checkpoint saved'); }
  }
  await flush(true);
  save(true);
  const minutes = (Date.now() - t0) / 60000;
  const summary = {
    listings_before: startCount,
    listings_after: records.size,
    repos: new Set([...records.values()].map((r) => r.repo.toLowerCase())).size,
    purged_fixtures_or_excluded: purged,
    added: stats.added,
    updated_or_removed: stats.updated,
    search_requests: stats.search,
    graphql_requests: stats.graphql,
    search_hits: stats.hits,
    hits_read: stats.newHits,
    skipped: stats.skipped,
    errors: stats.errors,
    sleeps: stats.sleeps.length,
    sleep_seconds: Math.round(stats.sleeps.reduce((a, s) => a + s.ms, 0) / 1000),
    minutes: Math.round(minutes * 10) / 10,
    minutes_per_1000_added: stats.added ? Math.round((minutes / stats.added) * 1000 * 10) / 10 : null,
    network_stop: stats.network,
    unread_hits_saved: state.pending.length,
    queue_left: state.queue.length,
    later_left: state.later.length,
  };
  console.log(JSON.stringify(summary, null, 2));
}

// Ctrl+C or a scheduler stop: save what we have.
process.on('SIGINT', () => { log('stopped, saving'); try { save(true); } catch (e) { console.error('save failed', e); } process.exit(130); });
run().catch((e) => { console.error(e); try { save(true); } catch (e2) { console.error('save failed', e2); } process.exit(1); });
