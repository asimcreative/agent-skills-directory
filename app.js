// Search page. Loads data/meta.json first, then only the search files and shards a query needs.
import { MARKETPLACE_BIT, SHARD_SIZE, bucketOf, card, esc, fmt, tokens } from './shared.mjs';

const PAGE = 24;
const $ = (id) => document.getElementById(id);
const el = { form: $('search-form'), q: $('q'), lic: $('f-license'), stars: $('f-stars'), flags: $('f-flags'), mp: $('f-mp'), sort: $('f-sort'), status: $('status'), results: $('results'), more: $('more'), theme: $('theme') };
const cache = { shards: new Map(), buckets: new Map(), cols: null };
let meta = null;
let ids = []; // current result ids, in display order
let shown = 0;
let run = 0; // guards against an older search finishing after a newer one

const getJSON = (url) => fetch(url).then((r) => { if (!r.ok) throw new Error(url + ' ' + r.status); return r.json(); });
const once = (map, key, load) => { if (!map.has(key)) map.set(key, load().catch((e) => { map.delete(key); throw e; })); return map.get(key); };

function cols() {
  if (!cache.cols) cache.cols = getJSON('data/cols.json').catch((e) => { cache.cols = null; throw e; });
  return cache.cols;
}
const shard = (n) => once(cache.shards, n, () => getJSON(`data/shards/${String(n).padStart(4, '0')}.json`));
function bucket(b) {
  if (!meta.buckets.includes(b)) return Promise.resolve({});
  return once(cache.buckets, b, () => getJSON(`data/search/${b}.json`).then((obj) => {
    // Undo the delta encoding once per file.
    for (const k in obj) obj[k] = obj[k].map((list) => { let v = 0; return list.map((d) => (v += d)); });
    return obj;
  }));
}

// ---------- state in the URL ----------
function readUrl() {
  const p = new URLSearchParams(location.search);
  el.q.value = p.get('q') || '';
  el.lic.value = p.get('license') ?? '';
  el.stars.value = p.get('stars') || '0';
  el.flags.value = p.get('flags') || '';
  el.mp.checked = p.get('mp') === '1';
  el.sort.value = p.get('sort') || 'best';
  if (el.stars.selectedIndex < 0) el.stars.value = '0';
  if (el.lic.selectedIndex < 0) el.lic.value = '';
}
function writeUrl() {
  const p = new URLSearchParams();
  if (el.q.value.trim()) p.set('q', el.q.value.trim());
  if (el.lic.value) p.set('license', el.lic.value);
  if (el.stars.value !== '0') p.set('stars', el.stars.value);
  if (el.flags.value) p.set('flags', el.flags.value);
  if (el.mp.checked) p.set('mp', '1');
  if (el.sort.value !== 'best') p.set('sort', el.sort.value);
  const s = p.toString();
  history.replaceState(null, '', s ? '?' + s : location.pathname);
}

// ---------- search ----------
async function match(q) {
  const terms = tokens(q);
  if (!terms.length) return null; // no usable words: every listing
  const sets = await Promise.all(terms.map(async (t) => {
    const b = await bucket(bucketOf(t));
    const hit = new Map(); // id -> 2 when the term is in the name, 1 when elsewhere
    for (const k in b) {
      if (!k.startsWith(t)) continue;
      const exact = k === t;
      for (const id of b[k][0]) hit.set(id, Math.max(hit.get(id) || 0, exact ? 3 : 2));
      for (const id of b[k][1]) if (!hit.has(id)) hit.set(id, 1);
    }
    return hit;
  }));
  sets.sort((a, b) => a.size - b.size);
  const out = new Map();
  for (const [id, s] of sets[0]) {
    let score = s;
    let ok = true;
    for (let i = 1; i < sets.length && ok; i++) { const v = sets[i].get(id); if (!v) ok = false; else score += v; }
    if (ok) out.set(id, score);
  }
  return out;
}

async function search() {
  const my = ++run;
  writeUrl();
  const q = el.q.value.trim();
  const licIdx = el.lic.value === '' ? -1 : meta.licenses.findIndex(([id]) => (id || 'none') === el.lic.value);
  const minStars = Number(el.stars.value);
  const flagMode = el.flags.value;
  const mp = el.mp.checked;
  const sort = el.sort.value;
  const needCols = licIdx >= 0 || minStars > 0 || flagMode || mp || sort === 'recent';
  el.status.textContent = 'Searching…';
  let found;
  let c;
  try {
    [found, c] = await Promise.all([match(q), needCols ? cols() : null]);
  } catch (e) {
    if (my === run) el.status.textContent = 'Could not load the index. Check your connection and try again.';
    return;
  }
  if (my !== run) return;
  let list = found ? [...found.keys()] : Array.from({ length: meta.count }, (_, i) => i);
  if (c) {
    list = list.filter((id) => (licIdx < 0 || c.lic[id] === licIdx)
      && c.stars[id] >= minStars
      && (!mp || (c.bits[id] & MARKETPLACE_BIT))
      && (!flagMode || (flagMode === 'none' ? (c.bits[id] & 31) === 0 : (c.bits[id] & 31) !== 0)));
  }
  if (sort === 'recent') list.sort((a, b) => c.pushed[b] - c.pushed[a] || a - b);
  else if (sort === 'best' && found) list.sort((a, b) => found.get(b) - found.get(a) || a - b);
  else list.sort((a, b) => a - b); // ids are already in most-stars order
  ids = list;
  shown = 0;
  el.results.innerHTML = '';
  await more(my);
}

async function more(my = run) {
  const slice = ids.slice(shown, shown + PAGE);
  const need = [...new Set(slice.map((id) => Math.floor(id / SHARD_SIZE)))];
  let shards;
  try { shards = await Promise.all(need.map(shard)); } catch (e) { if (my === run) el.status.textContent = 'Could not load results. Try again.'; return; }
  if (my !== run) return;
  const byShard = new Map(need.map((n, i) => [n, shards[i]]));
  const html = slice.map((id) => card(byShard.get(Math.floor(id / SHARD_SIZE))[id % SHARD_SIZE])).join('');
  el.results.insertAdjacentHTML('beforeend', html);
  shown += slice.length;
  if (!ids.length) el.results.innerHTML = `<div class="empty"><p><strong>No skills match${el.q.value.trim() ? ` "${esc(el.q.value.trim())}"` : ''}.</strong></p><p>Try fewer or shorter words, or clear the filters.</p></div>`;
  el.more.hidden = shown >= ids.length;
  el.more.textContent = `Show more (${fmt(ids.length - shown)} left)`;
  const what = el.q.value.trim() ? `for "${el.q.value.trim()}"` : '';
  el.status.textContent = ids.length ? `${fmt(ids.length)} ${ids.length === 1 ? 'skill' : 'skills'} ${what}, showing ${fmt(shown)}`.replace(/\s+,/, ',') : 'No results';
}

// ---------- start ----------
function fillLicenses() {
  const top = meta.licenses.map(([id, n], i) => ({ id, n, i })).filter((l) => l.n > 0);
  el.lic.insertAdjacentHTML('beforeend', top.map((l) => `<option value="${esc(l.id || 'none')}">${esc(l.id || 'No license')} (${fmt(l.n)})</option>`).join(''));
}

let timer = 0;
function later() { clearTimeout(timer); timer = setTimeout(search, 220); }

async function start() {
  try { meta = await getJSON('data/meta.json'); } catch (e) { el.status.textContent = 'Could not load the index.'; return; }
  document.querySelectorAll('[data-count]').forEach((n) => (n.textContent = fmt(meta.count)));
  document.querySelectorAll('[data-repos]').forEach((n) => (n.textContent = fmt(meta.repos)));
  document.querySelectorAll('[data-updated]').forEach((n) => (n.textContent = meta.updated));
  fillLicenses();
  readUrl();
  el.q.addEventListener('input', later);
  el.form.addEventListener('submit', (e) => { e.preventDefault(); search(); });
  for (const s of [el.lic, el.stars, el.flags, el.mp, el.sort]) s.addEventListener('change', search);
  el.more.addEventListener('click', () => more());
  search();
}

// Copy buttons in the install hints.
document.addEventListener('click', (e) => {
  const b = e.target.closest('.copy');
  if (!b) return;
  const text = b.parentElement.querySelector('code').textContent;
  navigator.clipboard.writeText(text).then(() => { b.textContent = 'Copied'; setTimeout(() => (b.textContent = 'Copy'), 1500); }, () => { b.textContent = 'Select and copy'; });
});

el.theme.addEventListener('click', () => {
  const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  const next = dark ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('theme', next); } catch (e) {}
});

start();
