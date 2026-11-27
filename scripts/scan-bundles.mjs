#!/usr/bin/env node
// scan-bundles.mjs — offline secret-shape scan of the published Pages bundles.
// No dependencies. Never prints a full match: only pattern, file, byte offset and
// a redacted preview (first 4 chars + length). JWTs additionally report the decoded
// `role` and the first 4 chars of the project `ref` (Supabase), nothing else.
//
// Usage:
//   node scripts/scan-bundles.mjs              # working tree (git-tracked files)
//   node scripts/scan-bundles.mjs --history    # + every blob ever committed (all refs)
//   node scripts/scan-bundles.mjs --json       # machine-readable output
//   node scripts/scan-bundles.mjs --all-info   # also list every INFO hit (default: counts only)
// Exit code: 1 if any HIGH-severity hit (working tree or history), else 0.

import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const args = new Set(process.argv.slice(2));
const HISTORY = args.has('--history');
const JSON_OUT = args.has('--json');
const ALL_INFO = args.has('--all-info');
const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const git = (...a) => execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8', maxBuffer: 1 << 28 });

const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.mp3', '.mp4', '.pdf', '.zip']);

// severity: HIGH = would be a real secret if genuine → exit 1; MEDIUM = needs a human look;
// INFO = usually harmless in a bundle (framework strings, dev fallbacks).
const PATTERNS = [
  { name: 'google-api-key', sev: 'HIGH', re: /AIza[0-9A-Za-z_-]{35}/g },
  { name: 'anthropic-key', sev: 'HIGH', re: /sk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: 'openai-style-sk', sev: 'HIGH', re: /\bsk-(?!ant-)(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  { name: 'stripe-secret-live', sev: 'HIGH', re: /\b(?:sk|rk)_live_[0-9A-Za-z]{10,}/g },
  { name: 'stripe-publishable-live', sev: 'MEDIUM', re: /\bpk_live_[0-9A-Za-z]{10,}/g },
  { name: 'supabase-secret-key', sev: 'HIGH', re: /\bsb_secret_[A-Za-z0-9_-]{10,}/g },
  { name: 'supabase-publishable-key', sev: 'MEDIUM', re: /\bsb_publishable_[A-Za-z0-9_-]{10,}/g },
  { name: 'supabase-project-url', sev: 'INFO', re: /\bhttps:\/\/[a-z0-9]{20}\.supabase\.co\b/g },
  { name: 'jwt', sev: 'JWT', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { name: 'service_role-literal', sev: 'MEDIUM', re: /service_role/g },
  { name: 'private-key-pem', sev: 'HIGH', re: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/g },
  { name: 'bearer-literal', sev: 'HIGH', re: /Bearer\s+[A-Za-z0-9._~+/=-]{24,}/g },
  { name: 'basic-auth-url', sev: 'HIGH', re: /\b[a-z][a-z0-9+.-]*:\/\/[A-Za-z0-9._%-]{1,64}:[^\s/@"'`<>]{1,128}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g },
  { name: 'firebase-config', sev: 'MEDIUM', re: /apiKey\s*:\s*["'][^"']{10,}["']\s*,\s*authDomain\s*:/g },
  { name: 'github-token', sev: 'HIGH', re: /\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{20,}/g },
  { name: 'aws-access-key', sev: 'HIGH', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'slack-token', sev: 'HIGH', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { name: 'tailnet-host', sev: 'MEDIUM', re: /\b[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\b/g },
  { name: 'tailnet-ip-100.64/10', sev: 'MEDIUM', re: /(?<![\d.])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}(?![\d.])/g },
  { name: 'coolify/vps-host', sev: 'MEDIUM', re: /\b[a-z0-9.-]*(?:coolify|sslip\.io|nip\.io|traefik\.me)[a-z0-9.-]*/gi },
  { name: 'private-ip-10/8', sev: 'INFO', re: /(?<![\d.])10\.\d{1,3}\.\d{1,3}\.\d{1,3}(?![\d.])/g },
  { name: 'private-ip-192.168', sev: 'INFO', re: /(?<![\d.])192\.168\.\d{1,3}\.\d{1,3}(?![\d.])/g },
  { name: 'loopback', sev: 'INFO', re: /\blocalhost(?::\d+)?\b|(?<![\d.])127\.0\.0\.1(?![\d.])/g },
  { name: 'sourceMappingURL', sev: 'MEDIUM', re: /[#@]\s*sourceMappingURL=(?!data:)\S+/g },
  { name: 'inline-sourcemap', sev: 'MEDIUM', re: /[#@]\s*sourceMappingURL=data:/g },
];

const redact = (s) => `${s.slice(0, 4)}…(len ${s.length})`;

function b64urlJson(part) {
  try { return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); }
  catch { return null; }
}

function classifyJwt(tok) {
  const p = b64urlJson(tok.split('.')[1]) || {};
  const role = typeof p.role === 'string' ? p.role : '?';
  const ref = typeof p.ref === 'string' ? p.ref.slice(0, 4) : '-';
  const sev = role === 'anon' ? 'MEDIUM' : 'HIGH';
  return { sev, extra: `role=${role} ref=${ref}…` };
}

function scanBuffer(buf, file) {
  if (buf.subarray(0, 8000).includes(0)) return [];
  const text = buf.toString('latin1'); // byte offsets == string offsets
  const hits = [];
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    for (const m of text.matchAll(p.re)) {
      let sev = p.sev, extra = '';
      if (p.name === 'jwt') ({ sev, extra } = classifyJwt(m[0]));
      hits.push({ pattern: p.name, sev, file, offset: m.index, preview: redact(m[0]), extra });
    }
  }
  return hits;
}

// ---------- self-test (synthetic, assembled at runtime so no secret-shaped literal is in this file) ----------
if (args.has('--selftest')) {
  const r = (n, c = 'x') => c.repeat(n);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const samples = {
    'google-api-key': 'AI' + 'za' + r(35, 'A'),
    'anthropic-key': 'sk-' + 'ant-' + r(30, 'b'),
    'openai-style-sk': 'sk-' + r(30, 'c'),
    'stripe-secret-live': 'sk_' + 'live_' + r(20, 'd'),
    'private-key-pem': '-----BEGIN ' + 'PRIVATE KEY-----',
    'basic-auth-url': 'https://' + 'user:pw' + '@example.com',
    'jwt': b64({ alg: 'HS256' }) + '.' + b64({ role: 'service_role', ref: 'abcdefghijklmnopqrst' }) + '.' + r(20, 'e'),
    'tailnet-ip-100.64/10': '100.' + '100.1.2',
    'sourceMappingURL': '//# source' + 'MappingURL=app.js.map',
  };
  let ok = true;
  for (const [name, s] of Object.entries(samples)) {
    const h = scanBuffer(Buffer.from(`;var q="${s}";`), 'selftest');
    const hit = h.find((x) => x.pattern === name);
    const leaks = h.some((x) => x.preview.length > 20 && x.preview.includes(s));
    console.log(`${hit && !leaks ? 'ok  ' : 'FAIL'} ${name} ${hit ? hit.sev + ' ' + hit.preview + ' ' + hit.extra : ''}`);
    ok = ok && !!hit && !leaks;
  }
  process.exit(ok ? 0 : 2);
}

const appOf = (f) => (f.includes('/') ? f.split('/')[0] : '(root)');

// ---------- working tree ----------
const files = git('ls-files', '-z').split('\0').filter(Boolean);
const apps = new Map();
const treeHits = [];
for (const f of files) {
  const app = appOf(f);
  const a = apps.get(app) || { app, files: 0, bytes: 0, entry: [] };
  const abs = path.join(ROOT, f);
  let size = 0; try { size = statSync(abs).size; } catch { continue; }
  a.files++; a.bytes += size;
  if (/^[^/]+\/index\.html$/.test(f) || f === 'index.html') a.entry.push(f);
  if (f.endsWith('.map')) treeHits.push({ pattern: 'source-map-file', sev: 'MEDIUM', file: f, offset: 0, preview: `(file, ${size} B)`, extra: '' });
  apps.set(app, a);
  if (!BINARY_EXT.has(path.extname(f).toLowerCase())) treeHits.push(...scanBuffer(readFileSync(abs), f));
}

// ---------- history ----------
let histHits = [];
let blobCount = 0;
if (HISTORY) {
  // blob sha -> paths, and per (path, blob) first-introduced / replaced-in commits
  const objs = git('rev-list', '--all', '--objects').split('\n').filter(Boolean);
  const blobPaths = new Map();
  for (const line of objs) {
    const sp = line.indexOf(' ');
    if (sp < 0) continue;
    const sha = line.slice(0, sp), p = line.slice(sp + 1);
    if (!blobPaths.has(sha)) blobPaths.set(sha, new Set());
    blobPaths.get(sha).add(p);
  }
  // only blobs (filter types via batch-check)
  const shas = [...blobPaths.keys()];
  const types = execFileSync('git', ['-C', ROOT, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
    { input: shas.join('\n') + '\n', encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n');
  const blobs = types.map((l) => l.split(' ')).filter((x) => x[1] === 'blob').map((x) => x[0]);
  blobCount = blobs.length;

  // timeline: commit order oldest→newest, track which blob each path holds
  const log = git('log', '--all', '--reverse', '--topo-order', '--no-renames', '--raw', '--no-abbrev', '--format=C %h %cs');
  const seen = new Map(); // `${blob}` -> {first, firstDate, last, lastDate, paths:Set}
  let cur = null;
  for (const line of log.split('\n')) {
    if (line.startsWith('C ')) { const [, h, d] = line.split(' '); cur = { h, d }; continue; }
    if (!line.startsWith(':')) continue;
    const [meta, p] = line.split('\t');
    const [, , , oldB, newB, st] = meta.split(' ');
    if (st !== 'D') {
      const e = seen.get(newB) || { first: cur.h, firstDate: cur.d, removed: null, paths: new Set() };
      e.paths.add(p); e.removed = null; seen.set(newB, e);
    }
    if (oldB && !/^0+$/.test(oldB) && oldB !== newB) {
      const e = seen.get(oldB); if (e) e.removed = `${cur.h} ${cur.d}`;
    }
  }
  const tipBlobs = new Set(git('ls-tree', '-r', 'HEAD').split('\n').filter(Boolean).map((l) => l.split(/\s+/)[2]));

  // stream contents
  const contents = await new Promise((resolve, reject) => {
    const ch = spawn('git', ['-C', ROOT, 'cat-file', '--batch'], { stdio: ['pipe', 'pipe', 'inherit'] });
    const chunks = []; ch.stdout.on('data', (c) => chunks.push(c));
    ch.on('close', () => resolve(Buffer.concat(chunks))); ch.on('error', reject);
    ch.stdin.end(blobs.join('\n') + '\n');
  });
  let off = 0;
  for (let i = 0; i < blobs.length; i++) {
    const nl = contents.indexOf(10, off);
    const [sha, , sz] = contents.subarray(off, nl).toString().split(' ');
    const size = Number(sz);
    const body = contents.subarray(nl + 1, nl + 1 + size);
    off = nl + 1 + size + 1;
    const p = [...(blobPaths.get(sha) || ['?'])][0];
    if (BINARY_EXT.has(path.extname(p).toLowerCase())) continue;
    const e = seen.get(sha);
    for (const h of scanBuffer(body, p)) {
      histHits.push({ ...h, blob: sha.slice(0, 10), atTip: tipBlobs.has(sha),
        firstSeen: e ? `${e.first} ${e.firstDate}` : '?',
        lastSeen: tipBlobs.has(sha) ? 'HEAD (still live)' : (e && e.removed ? `replaced in ${e.removed}` : '?') });
    }
  }
}

// ---------- output ----------
const highTree = treeHits.filter((h) => h.sev === 'HIGH');
const highHist = histHits.filter((h) => h.sev === 'HIGH');
if (JSON_OUT) {
  console.log(JSON.stringify({ apps: [...apps.values()], treeHits, histHits, blobCount }, null, 1));
} else {
  console.log('# Per-app summary (working tree, git-tracked files)');
  console.log('app'.padEnd(14), 'files'.padStart(5), 'bytes'.padStart(9), ' HIGH MED INFO  entry');
  for (const a of [...apps.values()].sort((x, y) => x.app.localeCompare(y.app))) {
    const hs = treeHits.filter((h) => appOf(h.file) === a.app);
    const c = (s) => String(hs.filter((h) => h.sev === s).length).padStart(4);
    console.log(a.app.padEnd(14), String(a.files).padStart(5), String(a.bytes).padStart(9), c('HIGH'), c('MEDIUM'), c('INFO'), ' ', a.entry.join(',') || '-');
  }
  const show = (list, label) => {
    console.log(`\n# ${label}: ${list.length} hits (HIGH ${list.filter((h) => h.sev === 'HIGH').length})`);
    const groups = new Map();
    for (const h of list) {
      if (h.sev === 'INFO' && !ALL_INFO) {
        const k = `INFO ${h.pattern} ${appOf(h.file)}`; groups.set(k, (groups.get(k) || 0) + 1); continue;
      }
      console.log(`${h.sev.padEnd(6)} ${h.pattern.padEnd(22)} ${h.file}@${h.offset} ${h.preview} ${h.extra}` +
        (h.blob ? ` blob=${h.blob} first=${h.firstSeen} last=${h.lastSeen}` : ''));
    }
    for (const [k, n] of groups) console.log(`${k} ×${n} (use --all-info to list)`);
  };
  show(treeHits, 'Working tree');
  if (HISTORY) show(histHits.filter((h) => !h.atTip), `History-only (${blobCount} blobs scanned, hits in blobs no longer at HEAD)`);
  console.log(`\nRESULT: HIGH in tree=${highTree.length}${HISTORY ? `, HIGH in history-only=${highHist.filter((h) => !h.atTip).length}` : ''}`);
}
process.exit(highTree.length || highHist.length ? 1 : 0);
