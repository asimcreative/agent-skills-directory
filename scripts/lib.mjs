// Shared helpers for the crawler, the build and the tests.
// Nothing here keeps the text of a SKILL.md file: callers read the name, the description and the flags, then drop the text.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FLAGS } from '../shared.mjs';

export { FLAGS, MARKETPLACE_BIT, SHARD_SIZE, bucketOf, tokens, card, esc, fmt } from '../shared.mjs';

export const SITE = 'https://asimcreative.github.io/agent-skills-directory/';
export const REPO = 'asimcreative/agent-skills-directory';
export const DESC_MAX = 200;
export const NAME_MAX = 80;

// Light safety signals (labels in shared.mjs). They only say "read this part before you install"; they never prove a skill safe or unsafe.
const RE = {
  pipe: /\b(?:curl|wget|iwr|invoke-webrequest)\b[^\n|]{0,300}\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b|\b(?:curl|wget)\b[^\n|]{0,300}\|\s*(?:sudo\s+)?(?:python3?|node|perl|ruby|iex)\b|\b(?:ba|z)?sh\s+(?:-c\s+)?["']?\$\(\s*(?:curl|wget)\b|\biex\s*\(\s*(?:new-object|iwr|invoke-webrequest|irm)\b/i,
  eval: /\beval\s*\(|\beval\s+["'`$]|\bnew\s+Function\s*\(|\bexec\s*\(\s*(?:compile|base64|bytes\.fromhex|requests\.get|urllib)/i,
  b64blob: /[A-Za-z0-9+/]{240,}={0,2}/,
  b64exec: /\bbase64\s+(?:-d|--decode|-D)\b[^\n]{0,120}\|\s*(?:sudo\s+)?(?:ba|z)?sh\b|\bb64decode\([^\n]{0,200}\)[^\n]{0,40}\b(?:exec|eval)\b|\b(?:exec|eval)\s*\([^\n]{0,60}b64decode|FromBase64String\([^\n]{0,200}(?:iex|Invoke-Expression)/i,
  rmrf: /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\b/,
  secretSource: /(?:~|\$HOME|%USERPROFILE%|\/home\/\w+|\/root)\/\.(?:ssh|aws|gnupg|kube|docker|netrc|git-credentials|npmrc|pypirc)\b|\bid_(?:rsa|ed25519|ecdsa)\b|\.aws\/credentials|\bprintenv\b|(?:^|[\s;|&])env\s*(?:\||>)|\bcat\s+[^\n]{0,40}\.env\b|\bos\.environ\b(?!\s*(?:\[|\.get))|JSON\.stringify\(\s*process\.env\s*\)|\bGet-ChildItem\s+env:|\bsecurity\s+find-(?:generic|internet)-password\b|Login Data|keychain/i,
  secretSink: /\b(?:curl|wget)\b[^\n]{0,200}(?:\s-d\b|--data|\s-F\b|--form|--upload-file|\s-T\b|-X\s*POST)|\bnc\s+(?:-\w+\s+)*[\w.-]+\s+\d{2,5}\b|\/dev\/tcp\/|\brequests\.(?:post|put)\(|\bfetch\([^\n]{0,200}method\s*:\s*['"](?:POST|PUT)|webhook\.site|ngrok\.io|pastebin\.com|discord(?:app)?\.com\/api\/webhooks|Invoke-RestMethod[^\n]{0,200}-Method\s+Post/i,
};

export function safetyFlags(text) {
  const t = String(text || '');
  const out = [];
  if (RE.pipe.test(t)) out.push('pipe-to-shell');
  if (RE.eval.test(t)) out.push('eval');
  if (RE.b64blob.test(t.replace(/data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]+/gi, '')) || RE.b64exec.test(t)) out.push('base64');
  if (RE.rmrf.test(t)) out.push('rm-rf');
  if (RE.secretSource.test(t) && RE.secretSink.test(t)) out.push('secrets');
  return out;
}

export function flagBits(flags) {
  let b = 0;
  for (const f of flags || []) { const d = FLAGS.find((x) => x.id === f); if (d) b |= d.bit; }
  return b;
}

// Reads the top-level name and description keys of a YAML front matter block.
// Covers plain, quoted, folded (>) and literal (|) values. Returns null when there is no front matter.
export function parseFrontMatter(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const m = text.match(/^\s*---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/);
  if (!m) return null;
  const lines = m[1].split('\n');
  const out = {};
  for (let i = 0; i < lines.length; i++) {
    const km = lines[i].match(/^([A-Za-z_][\w-]*)\s*:(?:\s+(.*)|\s*)$/);
    if (!km) continue;
    const key = km[1].toLowerCase();
    const v = (km[2] || '').trim();
    const cont = [];
    let j = i + 1;
    while (j < lines.length && (/^[ \t]+\S/.test(lines[j]) || lines[j].trim() === '')) cont.push(lines[j++]);
    i = j - 1;
    if (key !== 'name' && key !== 'description') continue;
    if (out[key] !== undefined) continue;
    let val;
    if (/^[|>][-+0-9]*\s*(?:#.*)?$/.test(v)) {
      const body = cont.map((s) => s.trim());
      val = v[0] === '>' ? body.join(' ') : body.join('\n');
    } else if (v.startsWith('"') || v.startsWith("'")) {
      val = unquote([v, ...cont.map((s) => s.trim())].join(' '));
    } else {
      val = [v.replace(/\s+#.*$/, ''), ...cont.map((s) => s.trim())].join(' ');
    }
    out[key] = val;
  }
  return out;
}

function unquote(s) {
  const q = s[0];
  let r = '';
  for (let i = 1; i < s.length; i++) {
    const c = s[i];
    if (q === '"' && c === '\\' && i + 1 < s.length) {
      const n = s[++i];
      r += ({ n: ' ', t: ' ', '"': '"', '\\': '\\', '/': '/' })[n] ?? n;
      continue;
    }
    if (c === q) {
      if (q === "'" && s[i + 1] === "'") { r += "'"; i++; continue; }
      return r;
    }
    r += c;
  }
  return r;
}

export function clean(s, max) {
  let t = String(s ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  if (t.length > max) t = t.slice(0, max - 1).replace(/\s+\S*$/, (w) => (w.length < 25 ? '' : w)).trimEnd() + '…';
  return t;
}

export const keyOf = (repo, path) => `${String(repo).toLowerCase()}/${path}`;
export const shortHash = (s) => createHash('sha1').update(s).digest('hex').slice(0, 12);
export const today = () => new Date().toISOString().slice(0, 10);

export const RECORD_KEYS = ['name', 'description', 'repo', 'path', 'branch', 'url', 'stars', 'license', 'pushed_at', 'fetched_at', 'flags', 'marketplace'];

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const LISTINGS = join(ROOT, 'data', 'listings.jsonl'); // the local store (gitignored); the published copy lives on gh-pages
export const STATE_FILE = join(ROOT, 'data', 'state.json');
export const STATE_KEYS = ['queue', 'later', 'pending', 'rejected', 'runs', 'totals'];

// Writes a file in one step: a crash or a full disk leaves the old file in place, never half of a new one.
export function writeAtomic(file, text) {
  const tmp = file + '.tmp';
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

export function readListings(file = LISTINGS) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

export function writeListings(records, file = LISTINGS) {
  const sorted = [...records].sort((a, b) => (keyOf(a.repo, a.path) < keyOf(b.repo, b.path) ? -1 : 1));
  writeAtomic(file, sorted.map((r) => JSON.stringify(r)).join('\n') + (sorted.length ? '\n' : ''));
}

// Test fixtures and collections of deliberately malicious sample skills: SKILL.md files that are not meant to be installed.
// Matched on folder names only, so a real skill that merely talks about testing or security is kept.
const FIXTURE_DIR = /(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__|testdata|test[-_]data|__mocks__|malicious(?:[-_]skills?)?|poisoned(?:[-_]skills?)?)\/(?:[^/]+\/)+/i; // a skill whose own folder is named test/ is kept
const FIXTURE_REPO = /\/(?:poisoned|malicious)[-_]?skills?$/i;
export const isFixture = (repo, path) => FIXTURE_DIR.test(path) || FIXTURE_REPO.test(repo);
