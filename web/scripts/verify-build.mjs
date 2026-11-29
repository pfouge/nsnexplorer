#!/usr/bin/env node
// verify-build.mjs: run by `npm run build` after `astro build`; a failure fails the build and so the
// deploy. Checks the prerendered site (web/dist) against src/lib/ads-config.ts and the index policy:
//   - every page declares its kind (<meta name="nsn:page">), and the AdSense script and the
//     google-adsense-account meta are on exactly the pages the page-kind rule allows (indexable
//     content pages), including the home page; consent defaults come before any Google tag; no ad
//     unit renders while units are off; labels, unit count and tables obey the rules;
//   - public/ads.txt is exactly the switch file's line;
//   - no static sitemap lists a noindex page (skipped when QA_NOINDEX=1, for QA builds that noindex
//     everything); /sitemap.xml exists and lists every urlset file;
//   - About, Contact, Privacy, Terms, Methodology and the 404 page exist.
// It also prints indexable hub, listing, topic, guide and tool pages under the own-text floor (the
// live verifier fails on those; the build only warns, because data-driven pages change nightly).
// usage: node --experimental-strip-types scripts/verify-build.mjs [dist]
import fs from 'node:fs';
import path from 'node:path';
import { ADS_TXT_LINE, MIN_OWN_WORDS, OWN_TEXT_KINDS } from '../src/lib/ads-config.ts';
import { adProblems, inspectHtml, ownWords } from './lib/ad-checks.mjs';

const dist = path.resolve(process.argv[2] ?? 'dist');
const fails = [];
const warns = [];
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const files = walk(dist);
const html = files.filter((f) => f.endsWith('.html'));
const rel = (f) => '/' + path.relative(dist, f).replace(/index\.html$/, '').replace(/\.html$/, '').split(path.sep).join('/');

const kinds = new Map();
let tagged = 0;
for (const f of html) {
  const t = fs.readFileSync(f, 'utf8');
  const p = rel(f);
  const facts = inspectHtml(t);
  if (facts.kind === null && /<html/i.test(t)) fails.push(`${p}: no <meta name="nsn:page">`);
  for (const x of adProblems(facts)) fails.push(`${p}: ${x}`);
  if (facts.tag) tagged++;
  kinds.set(p, facts);
  if (facts.kind && !facts.noindex && OWN_TEXT_KINDS.includes(facts.kind)) {
    const w = ownWords(t);
    if (w < MIN_OWN_WORDS) warns.push(`${p} (${facts.kind}): ${w} words of its own text (floor ${MIN_OWN_WORDS})`);
  }
}
if (!kinds.get('/')?.tag) fails.push('/: the home page must carry the ad tag');

// ads.txt
const adsTxt = path.join(dist, 'ads.txt');
const lines = fs.existsSync(adsTxt) ? fs.readFileSync(adsTxt, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')) : [];
if (lines.length !== 1 || lines[0] !== ADS_TXT_LINE) fails.push(`ads.txt must be exactly "${ADS_TXT_LINE}", found ${JSON.stringify(lines)}`);

// Sitemaps
if (process.env.QA_NOINDEX !== '1') {
  for (const sm of files.filter((f) => /[\\/]sitemap-\d+\.xml$/.test(f))) {
    for (const loc of [...fs.readFileSync(sm, 'utf8').matchAll(/<loc>https:\/\/nsnexplorer\.com(\/[^<]*)<\/loc>/g)].map((m) => decodeURIComponent(m[1]))) {
      const facts = kinds.get(loc);
      if (facts?.noindex) fails.push(`${path.basename(sm)} lists a noindex page: ${loc}`);
    }
  }
}
const sitemapXml = path.join(dist, 'sitemap.xml');
if (!fs.existsSync(sitemapXml)) fails.push('sitemap.xml missing');
else {
  const listed = [...fs.readFileSync(sitemapXml, 'utf8').matchAll(/<loc>https:\/\/nsnexplorer\.com\/([^<]+)<\/loc>/g)].map((m) => m[1]);
  for (const n of listed) if (!fs.existsSync(path.join(dist, n))) fails.push(`sitemap.xml lists ${n}, which the build did not write`);
  if (!listed.some((n) => /^sitemap-\d+\.xml$/.test(n))) fails.push('sitemap.xml lists no static sitemap');
  if (!listed.some((n) => /^sitemap-nsn-\d+\.xml$/.test(n))) fails.push('sitemap.xml lists no part sitemap');
}

// Trust pages
for (const [p, kind] of [['/about/', 'about'], ['/contact/', 'contact'], ['/privacy/', 'legal'], ['/terms/', 'legal'], ['/methodology/', 'methodology'], ['/404', 'not-found']]) {
  const f = kinds.get(p);
  if (!f) fails.push(`${p} not built`);
  else if (f.kind !== kind) fails.push(`${p}: kind ${f.kind}, expected ${kind}`);
}

for (const w of warns) console.warn(`verify-build: warning: ${w}`);
console.log(`verify-build: ${html.length} html files; ad tag on ${tagged}; ${warns.length} own-text warnings; ${fails.length} problems`);
if (fails.length) {
  console.error(fails.slice(0, 80).map((x) => `  - ${x}`).join('\n'));
  process.exit(1);
}
