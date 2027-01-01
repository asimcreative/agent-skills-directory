#!/usr/bin/env node
// Builds the whole site from the local store (data/listings.jsonl) into a folder, _site by default:
// the page, the static files, the listing shards, the column file, the search index, meta.json, sitemap.xml and llms.txt.
// The build writes to <out>.tmp first and swaps it in at the end, so a failed build never leaves half a site.
// Usage: node scripts/build.mjs [--out _site]
//        node scripts/build.mjs --import DIR   add the listings in DIR/*.json (shards of a published site) to the store
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FLAGS, MARKETPLACE_BIT, ROOT, SHARD_SIZE, SITE, REPO, bucketOf, card, flagBits, fmt, isFixture, keyOf, readListings, tokens, writeListings } from './lib.mjs';

export { ROOT };
const DATA = join(ROOT, 'data');
export const STATIC_FILES = ['app.js', 'shared.mjs', 'style.css', 'social.png', 'robots.txt', '.nojekyll', 'docs/demo.mp4', 'docs/poster.png'];

// Listings from the shard files of a built site (used to restore the store from gh-pages and to test a built site).
export function readShards(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const f of readdirSync(dir).filter((f) => /^\d{3,}\.json$/.test(f)).sort()) out.push(...JSON.parse(readFileSync(join(dir, f), 'utf8')));
  return out;
}

export function loadExclude() {
  const f = join(DATA, 'exclude.json');
  const x = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {};
  const repos = new Set((x.repos || []).map((r) => r.toLowerCase()));
  const owners = new Set((x.owners || []).map((r) => r.toLowerCase()));
  return (repo) => { const r = repo.toLowerCase(); return repos.has(r) || owners.has(r.split('/')[0]); };
}

export const sortRecords = (a, b) => b.stars - a.stars || (b.pushed_at > a.pushed_at ? 1 : b.pushed_at < a.pushed_at ? -1 : 0) || (a.repo.toLowerCase() < b.repo.toLowerCase() ? -1 : a.repo.toLowerCase() > b.repo.toLowerCase() ? 1 : 0) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

const json = (v) => JSON.stringify(v);

export function buildAll(input = readListings()) {
  const isExcluded = loadExclude();
  const seen = new Set();
  const records = [];
  for (const r of input) {
    const k = keyOf(r.repo, r.path);
    if (seen.has(k) || isExcluded(r.repo) || isFixture(r.repo, r.path)) continue;
    seen.add(k);
    records.push(r);
  }
  records.sort(sortRecords);
  const files = new Map();
  const put = (rel, text) => files.set(rel, text);

  // Shards: full listing records, SHARD_SIZE per file, in stars order. Record id = position in this order.
  for (let i = 0; i * SHARD_SIZE < records.length || i === 0; i++) {
    put(`data/shards/${String(i).padStart(4, '0')}.json`, '[\n' + records.slice(i * SHARD_SIZE, (i + 1) * SHARD_SIZE).map(json).join(',\n') + '\n]\n');
    if (!records.length) break;
  }

  // Columns for filters and sorting without loading the shards.
  const licCount = new Map();
  for (const r of records) licCount.set(r.license || '', (licCount.get(r.license || '') || 0) + 1);
  const licenses = [...licCount.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const licIndex = new Map(licenses.map(([l], i) => [l, i]));
  const day = (d) => Math.round(Date.parse(d + 'T00:00:00Z') / 86400000);
  const cols = {
    stars: records.map((r) => r.stars),
    pushed: records.map((r) => day(r.pushed_at)),
    lic: records.map((r) => licIndex.get(r.license || '')),
    bits: records.map((r) => flagBits(r.flags) | (r.marketplace ? MARKETPLACE_BIT : 0)),
  };
  put('data/cols.json', '{' + Object.entries(cols).map(([k, v]) => `"${k}":[${v.join(',')}]`).join(',\n') + '}\n');

  // Search index: one file per token prefix. Each token maps to [ids where it is in the name, ids where it is elsewhere], delta encoded.
  const buckets = new Map();
  const add = (tok, id, slot) => {
    const b = bucketOf(tok);
    if (!buckets.has(b)) buckets.set(b, new Map());
    const m = buckets.get(b);
    if (!m.has(tok)) m.set(tok, [[], []]);
    const list = m.get(tok)[slot];
    if (list[list.length - 1] !== id) list.push(id);
  };
  records.forEach((r, id) => {
    const folder = r.path.split('/').slice(-2, -1)[0] || r.repo.split('/')[1];
    const nameToks = new Set(tokens(r.name + ' ' + folder));
    for (const t of nameToks) add(t, id, 0);
    for (const t of tokens(r.description + ' ' + r.repo + ' ' + r.path)) if (!nameToks.has(t)) add(t, id, 1);
  });
  const delta = (a) => a.map((v, i) => (i ? v - a[i - 1] : v));
  const bucketNames = [...buckets.keys()].sort();
  for (const b of bucketNames) {
    const m = buckets.get(b);
    const keys = [...m.keys()].sort();
    put(`data/search/${b}.json`, '{' + keys.map((k) => `${json(k)}:[[${delta(m.get(k)[0]).join(',')}],[${delta(m.get(k)[1]).join(',')}]]`).join(',\n') + '}\n');
  }

  const repos = new Set(records.map((r) => r.repo.toLowerCase())).size;
  const updated = records.reduce((d, r) => (r.fetched_at > d ? r.fetched_at : d), '');
  const flagCounts = Object.fromEntries(FLAGS.map((f) => [f.id, records.filter((r) => r.flags.includes(f.id)).length]));
  const meta = {
    count: records.length,
    repos,
    updated,
    shard_size: SHARD_SIZE,
    shards: Math.max(1, Math.ceil(records.length / SHARD_SIZE)),
    licenses,
    flags: FLAGS.map((f) => ({ ...f, count: flagCounts[f.id] })),
    flagged: records.filter((r) => r.flags.length).length,
    marketplace: records.filter((r) => r.marketplace).length,
    buckets: bucketNames,
  };
  put('data/meta.json', JSON.stringify(meta, null, 1) + '\n');

  // Page, sitemap, llms.txt.
  const count = fmt(records.length);
  const vars = {
    COUNT: count,
    COUNT_RAW: String(records.length),
    REPOS: fmt(repos),
    UPDATED: updated || 'not yet',
    FLAGGED: fmt(meta.flagged),
    MARKETPLACE: fmt(meta.marketplace),
    CARDS: records.slice(0, 24).map(card).join('\n'),
    JSONLD: JSON.stringify([
      { '@context': 'https://schema.org', '@type': 'WebSite', name: 'Agent Skills Directory', url: SITE, description: `A searchable index of ${count} public agent skills (SKILL.md files) found on GitHub. Each listing links to its original author.`, author: { '@type': 'Person', name: 'Muhammad Asim Saleem', url: 'https://www.asimsaleem.dev' }, potentialAction: { '@type': 'SearchAction', target: { '@type': 'EntryPoint', urlTemplate: SITE + '?q={search_term_string}' }, 'query-input': 'required name=search_term_string' } },
      { '@context': 'https://schema.org', '@type': 'Dataset', name: 'Public agent skills on GitHub', description: `Metadata for ${count} public SKILL.md agent skills in ${fmt(repos)} GitHub repositories: name, short description, repository, path, stars, license and last push date. The skills themselves belong to their authors and are not copied here.`, url: SITE, dateModified: updated || undefined, creator: { '@type': 'Person', name: 'Muhammad Asim Saleem', url: 'https://www.asimsaleem.dev' }, isAccessibleForFree: true, distribution: { '@type': 'DataDownload', encodingFormat: 'application/json', contentUrl: SITE + 'data/meta.json' } },
      { '@context': 'https://schema.org', '@type': 'SoftwareSourceCode', name: 'agent-skills-directory', codeRepository: `https://github.com/${REPO}`, license: 'https://opensource.org/licenses/MIT', programmingLanguage: 'JavaScript', author: { '@type': 'Person', name: 'Muhammad Asim Saleem', url: 'https://www.asimsaleem.dev' } },
    ]).replace(/</g, '\\u003c'),
  };
  const tpl = readFileSync(join(ROOT, 'scripts', 'page.html'), 'utf8');
  put('index.html', tpl.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? vars[k] : m)));
  put('sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${SITE}</loc>${updated ? `<lastmod>${updated}</lastmod>` : ''}<changefreq>daily</changefreq></url>\n</urlset>\n`);
  put('llms.txt', `# Agent Skills Directory

> A searchable index of ${count} public agent skills (SKILL.md files) in ${fmt(repos)} GitHub repositories, updated ${updated || 'not yet'}. Each listing links to the original author's repository. The skills are not copied, reviewed or endorsed here.

Site: ${SITE}
Source: https://github.com/${REPO}
Owner: Muhammad Asim Saleem (https://www.asimsaleem.dev)

## What a listing holds

Skill name and description from the SKILL.md front matter (description cut to 200 characters), repository, file path, default branch, source URL, repository stars, license SPDX id, last push date, the date it was fetched, simple "review before installing" flags (curl piped to a shell, eval, base64 blobs, rm -rf, credential reads sent over the network) and whether the repository has a plugin marketplace file.

## Data files

- ${SITE}data/meta.json: counts, update date, licenses, flag counts, number of shards
- ${SITE}data/shards/0000.json: listings ${SHARD_SIZE} per file, most-starred first (0000, 0001, ...)
- ${SITE}data/cols.json: stars, last push day, license index and flag bits for every listing, in shard order
- ${SITE}data/search/<prefix>.json: token index, one file per two-letter token prefix

## Notes

- Flags come from simple text patterns. A skill without flags is not proven safe; read a skill before you install it.
- To have a listing removed, open an issue at https://github.com/${REPO}/issues with the repository URL.
`);
  return { files, meta };
}

// Builds into <out>.tmp, then swaps it in for <out>. Returns the meta and the number of files.
export function writeSite(input, out = join(ROOT, '_site')) {
  const { files, meta } = buildAll(input);
  for (const f of STATIC_FILES) files.set(f, readFileSync(join(ROOT, f)));
  const tmp = out + '.tmp';
  const old = out + '.old';
  rmSync(tmp, { recursive: true, force: true });
  for (const [rel, body] of files) {
    const abs = join(tmp, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  rmSync(old, { recursive: true, force: true });
  if (existsSync(out)) renameSync(out, old);
  renameSync(tmp, out);
  rmSync(old, { recursive: true, force: true });
  return { meta, fileCount: files.size };
}

function main() {
  const argv = process.argv.slice(2);
  const opt = (name) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : null; };
  const imp = opt('import');
  if (imp) {
    const byKey = new Map(readListings().map((r) => [keyOf(r.repo, r.path), r]));
    let added = 0;
    for (const r of readShards(resolve(imp))) { const k = keyOf(r.repo, r.path); if (!byKey.has(k)) added++; if (!byKey.has(k) || byKey.get(k).fetched_at < r.fetched_at) byKey.set(k, r); }
    writeListings([...byKey.values()]);
    console.log(`imported ${added} listings from ${imp}; the store now holds ${byKey.size}`);
    return;
  }
  const out = resolve(opt('out') || join(ROOT, '_site'));
  const { meta, fileCount } = writeSite(readListings(), out);
  console.log(`built ${fileCount} files into ${out}: ${meta.count} skills in ${meta.repos} repos, ${meta.shards} shards, ${meta.buckets.length} search files`);
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) main();
