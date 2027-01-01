// Code shared by the page (app.js) and the build (scripts/build.mjs): flag labels, search tokens and the result card.

export const FLAGS = [
  { id: 'pipe-to-shell', bit: 1, label: 'Pipes a download into a shell (curl | sh)' },
  { id: 'eval', bit: 2, label: 'Runs code through eval' },
  { id: 'base64', bit: 4, label: 'Holds a long base64 blob or decodes base64 into a command' },
  { id: 'rm-rf', bit: 8, label: 'Deletes files with rm -rf' },
  { id: 'secrets', bit: 16, label: 'Reads credential files or environment variables and sends data out' },
];
export const MARKETPLACE_BIT = 32;
export const SHARD_SIZE = 100; // small shards: a page of 24 results loads at most 24 small files, wherever the results sit

const STOP = new Set('a an and are as at be by can do for from has have how if in into is it its of on or our so than that the their them then this to up use used uses using via was when where which while who will with without you your yours skill skills agent agents md also any all more must should based help helps like make makes new not only other own such these those what'.split(' '));

// Splits text into search tokens: lower case, letters and digits only, stop words dropped.
export function tokens(text) {
  const out = new Set();
  const s = String(text || '').toLowerCase().normalize('NFKC');
  for (const raw of s.split(/[^\p{L}\p{N}]+/u)) {
    if (!raw) continue;
    const t = raw.length > 24 ? raw.slice(0, 24) : raw;
    if (t.length < 2 || STOP.has(t) || (/^\d+$/.test(t) && t.length > 4)) continue;
    out.add(t);
  }
  return [...out];
}

// Search file for a token: its first two characters when they are a-z or 0-9, otherwise the code point of its first character.
export function bucketOf(token) {
  const a = token.slice(0, 2);
  if (/^[a-z0-9]{2}$/.test(a)) return a;
  return 'u' + token.codePointAt(0).toString(16);
}

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const fmt = (n) => Number(n).toLocaleString('en-US');

// One result card. The same markup is pre-rendered into index.html and drawn by app.js.
export function card(r) {
  const repoUrl = `https://github.com/${r.repo}`;
  const dir = r.path.includes('/') ? r.path.slice(0, r.path.lastIndexOf('/')) : '';
  const local = r.repo.split('/')[1];
  const flags = r.flags.map((f) => (FLAGS.find((x) => x.id === f) || { label: f }).label);
  const copyTo = dir
    ? `<p>Then copy the folder <code>${esc(local + '/' + dir)}</code> (it holds the SKILL.md) into your agent's skills folder, for example <code>~/.claude/skills/</code> for all projects or <code>.claude/skills/</code> in one project. Other agents use their own skills folder.</p>`
    : `<p>The skill is the whole repository: copy the cloned <code>${esc(local)}</code> folder into your agent's skills folder, for example <code>~/.claude/skills/</code> for all projects or <code>.claude/skills/</code> in one project.</p>`;
  const market = r.marketplace
    ? `<p>This repository has a plugin marketplace file (<code>.claude-plugin/marketplace.json</code>). In an agent that reads plugin marketplaces:</p><pre><code>/plugin marketplace add ${esc(r.repo)}</code><button type="button" class="copy" aria-label="Copy command">Copy</button></pre><p>Or install it by hand:</p>`
    : '';
  return `<article class="card">
<div class="top"><h3><a href="${esc(r.url)}" rel="nofollow noopener" target="_blank">${esc(r.name)}</a></h3><span class="stars" title="Repository stars">★ ${fmt(r.stars)}</span></div>
<p class="desc">${esc(r.description)}</p>
<p class="repo"><a href="${esc(repoUrl)}" rel="nofollow noopener" target="_blank">${esc(r.repo)}</a> <span class="path">${esc(r.path)}</span></p>
<p class="meta"><span class="badge">${esc(r.license || 'No license')}</span><span class="badge">Pushed ${esc(r.pushed_at)}</span>${r.marketplace ? '<span class="badge mp">Plugin marketplace</span>' : ''}</p>
${flags.length ? `<div class="review"><strong>Review before installing</strong><ul>${flags.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></div>\n` : ''}<details class="install"><summary>How to install</summary>${market}<pre><code>git clone --depth 1 ${esc(repoUrl)}.git</code><button type="button" class="copy" aria-label="Copy command">Copy</button></pre>${copyTo}<p class="warn">Read the SKILL.md and any scripts it runs before you install it.</p></details>
<p class="links"><a class="btn" href="${esc(r.url)}" rel="nofollow noopener" target="_blank">View source</a><a class="btn ghost" href="${esc(repoUrl)}" rel="nofollow noopener" target="_blank">Repository</a></p>
</article>`;
}
