#!/usr/bin/env node
// check-site.mjs — offline static checks for the labinate-apps GitHub Pages tree. No dependencies.
//   1. every internal href/src in every tracked HTML file resolves to a tracked file
//      (site is served under the /labinate-apps/ base path)
//   2. sitemap.xml <loc> ↔ existing pages (missing / extra)
//   3. robots.txt sanity
//   4. root index.html links every top-level app dir; no dead links
// Usage: node scripts/check-site.mjs [--update-baseline] [--verbose]
// Exit 1 on any broken internal link NOT in scripts/check-site.baseline.json, on a sitemap
// entry pointing at a missing page, or on a root-index dead link.
// `bloom/` is out of scope: its HTML is not parsed (only existence of bloom/index.html is checked).

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const BASE = '/labinate-apps/';
const ORIGIN = 'https://labinate.github.io';
const SKIP_PARSE = new Set(['bloom']);
const argv = new Set(process.argv.slice(2));
const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const BASELINE = path.join(ROOT, 'scripts/check-site.baseline.json');
const files = execFileSync('git', ['-C', ROOT, 'ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const tracked = new Set(files);
const topDirs = [...new Set(files.filter((f) => f.includes('/')).map((f) => f.split('/')[0]))]
  .filter((d) => !d.startsWith('.') && d !== 'scripts');
const appOf = (f) => (f.includes('/') ? f.split('/')[0] : '(root)');

// site path (no leading slash, relative to repo root) -> tracked file or null
function resolveSitePath(p) {
  p = decodeURIComponent(p.replace(/^\/+/, ''));
  if (p === '' || p.endsWith('/')) return tracked.has(p + 'index.html') ? p + 'index.html' : null;
  if (tracked.has(p)) return p;
  if (tracked.has(p + '/index.html')) return p + '/index.html'; // Pages redirects dir → dir/
  if (tracked.has(p + '.html')) return p + '.html';               // Pages serves foo → foo.html
  return null;
}

// returns {kind:'skip'} | {kind:'internal', target, resolved} | {kind:'outside-base', target}
function classify(ref, fromFile) {
  ref = ref.trim().replace(/&amp;/g, '&');
  if (!ref || /^(#|mailto:|tel:|data:|javascript:|blob:|about:)/i.test(ref) || /[{}$]|\{\{/.test(ref)) return { kind: 'skip' };
  let url;
  try { url = new URL(ref, ORIGIN + BASE + fromFile); } catch { return { kind: 'skip' }; }
  if (url.origin !== ORIGIN) return { kind: 'skip' };
  if (!url.pathname.startsWith(BASE) && url.pathname + '/' !== BASE) return { kind: 'outside-base', target: url.pathname };
  const sitePath = url.pathname.slice(BASE.length);
  return { kind: 'internal', target: url.pathname, resolved: resolveSitePath(sitePath) };
}

const REF_RE = /\s(?:href|src|poster|data-src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const SRCSET_RE = /\ssrcset\s*=\s*"([^"]*)"/gi;

const broken = [];          // {app, file, ref, why}
const rootLinks = new Set();
let htmlCount = 0, refCount = 0;
for (const f of files.filter((x) => x.endsWith('.html'))) {
  if (SKIP_PARSE.has(appOf(f))) continue;
  htmlCount++;
  const html = readFileSync(path.join(ROOT, f), 'utf8').replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/gi, ''); // inline JS is not markup
  const refs = [...html.matchAll(REF_RE)].map((m) => m[1] ?? m[2]);
  for (const m of html.matchAll(SRCSET_RE)) refs.push(...m[1].split(',').map((s) => s.trim().split(/\s+/)[0]));
  for (const ref of refs) {
    const c = classify(ref, f);
    if (c.kind === 'skip') continue;
    refCount++;
    if (f === 'index.html' && c.kind === 'internal') rootLinks.add(c.target);
    if (c.kind === 'outside-base') broken.push({ app: appOf(f), file: f, ref, why: 'outside /labinate-apps/ base (404 on Pages)' });
    else if (!c.resolved) broken.push({ app: appOf(f), file: f, ref, why: 'no tracked file' });
  }
}

// baseline
const key = (b) => `${b.file} -> ${b.ref}`;
if (argv.has('--update-baseline')) {
  writeFileSync(BASELINE, JSON.stringify({ note: 'Pre-existing broken internal links (accepted baseline). Regenerate with --update-baseline.', broken: [...new Set(broken.map(key))].sort() }, null, 2) + '\n');
  console.log(`baseline written: ${broken.length} entries`);
}
const baseline = new Set(existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')).broken : []);
const newBroken = broken.filter((b) => !baseline.has(key(b)));
const fixedBaseline = [...baseline].filter((k) => !broken.some((b) => key(b) === k));

// sitemap
const sitemap = readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8');
const locs = [...sitemap.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]);
const smMissingPage = [], smOutside = [], smDupes = locs.filter((l, i) => locs.indexOf(l) !== i);
const smPages = new Set();
for (const l of locs) {
  let u; try { u = new URL(l); } catch { smOutside.push(l); continue; }
  if (u.origin !== ORIGIN || !u.pathname.startsWith(BASE)) { smOutside.push(l); continue; }
  const r = resolveSitePath(u.pathname.slice(BASE.length));
  if (!r) smMissingPage.push(l); else smPages.add(r);
}
// pages that should be in the sitemap: root, each top-level dir index, each guides/<slug>/index.html
const expectedPages = files.filter((f) => f === 'index.html' || /^[^/]+\/index\.html$/.test(f) || /^guides\/[^/]+\/index\.html$/.test(f));
const notInSitemap = expectedPages.filter((p) => !smPages.has(p));

// robots
const robots = existsSync(path.join(ROOT, 'robots.txt')) ? readFileSync(path.join(ROOT, 'robots.txt'), 'utf8') : '';
const robotsIssues = [];
if (!robots) robotsIssues.push('robots.txt missing');
if (!/^user-agent:\s*\*/im.test(robots)) robotsIssues.push('no "User-agent: *" group');
if (/^disallow:\s*\/\s*$/im.test(robots)) robotsIssues.push('"Disallow: /" blocks the whole site');
const smLine = (robots.match(/^sitemap:\s*(\S+)/im) || [])[1];
if (!smLine) robotsIssues.push('no Sitemap: line');
else if (smLine !== ORIGIN + BASE + 'sitemap.xml') robotsIssues.push(`Sitemap: points to ${smLine}`);
robotsIssues.push('note: a robots.txt under /labinate-apps/ is NOT at the host root, crawlers ignore it (sitemap must be submitted in Search Console)');

// root index coverage
const unlinkedDirs = topDirs.filter((d) => tracked.has(`${d}/index.html`) && !rootLinks.has(`${BASE}${d}/`) && !rootLinks.has(`${BASE}${d}`));
const rootDead = broken.filter((b) => b.file === 'index.html');

// output
const byApp = {};
for (const b of broken) (byApp[b.app] ||= []).push(b);
console.log(`# check-site: ${htmlCount} HTML files parsed (bloom/ skipped), ${refCount} internal refs`);
console.log(`\n## Broken internal links: ${broken.length} total, ${baseline.size} in baseline, ${newBroken.length} NEW`);
for (const [app, list] of Object.entries(byApp).sort()) {
  console.log(`  ${app}: ${list.length}`);
  if (argv.has('--verbose') || list.some((b) => !baseline.has(key(b))))
    for (const b of list) console.log(`    ${baseline.has(key(b)) ? '[baseline]' : '[NEW]     '} ${b.file} -> ${b.ref} (${b.why})`);
}
if (fixedBaseline.length) console.log(`  baseline entries now fixed (run --update-baseline): ${fixedBaseline.length}`);
console.log(`\n## sitemap.xml: ${locs.length} URLs; ${smMissingPage.length} point to missing pages; ${smOutside.length} outside base; ${smDupes.length} duplicates; ${notInSitemap.length} pages not listed`);
for (const l of smMissingPage) console.log(`  missing page: ${l}`);
for (const l of smOutside) console.log(`  outside base: ${l}`);
for (const l of smDupes) console.log(`  duplicate: ${l}`);
for (const p of notInSitemap) console.log(`  not in sitemap: ${p}`);
console.log(`\n## robots.txt: ${robotsIssues.length ? '' : 'ok'}`);
for (const r of robotsIssues) console.log(`  ${r}`);
console.log(`\n## root index.html: ${topDirs.length} top-level dirs, ${unlinkedDirs.length} unlinked, ${rootDead.length} dead links`);
for (const d of unlinkedDirs) console.log(`  unlinked dir: ${d}/`);
for (const b of rootDead) console.log(`  dead link: ${b.ref}`);

const fail = newBroken.length + smMissingPage.length + rootDead.length;
console.log(`\nRESULT: ${fail ? 'FAIL' : 'PASS'} (new broken=${newBroken.length}, sitemap→missing=${smMissingPage.length}, root dead=${rootDead.length})`);
process.exit(fail ? 1 : 0);
