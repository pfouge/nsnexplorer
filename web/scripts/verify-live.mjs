#!/usr/bin/env node
// verify-live.mjs: checks the deployed site (or a preview) by reading its HTML the way Google will.
// Runs after every production deploy (.github/workflows/verify-live.yml) and by hand:
//   DATABASE_URL=... node --experimental-strip-types web/scripts/verify-live.mjs https://nsnexplorer.com
// DATABASE_URL (read-only use) lets it pick real rich and thin part, supplier and solicitation pages;
// without it those checks are skipped.
//
// Checks:
//   - /ads.txt equals the switch file's line;
//   - fixed page types: kind, robots meta, ad tag and account meta per src/lib/ads-config.ts, consent
//     defaults before any Google tag, no ad unit while units are off;
//   - index policy against real rows: rich and thin part, supplier and solicitation pages (index vs
//     noindex,follow), page 2 of a class is noindex;
//   - a retired part URL answers 410 with the not-found page; an unknown path answers 404;
//   - every URL in the static sitemap answers 200, is indexable, obeys the ad rules and, for home,
//     hub, listing, topic, guide and tool pages, carries at least MIN_OWN_WORDS words of its own
//     text; a spread sample of the part and entity sitemaps answers 200 and is indexable.
import { ADS_TXT_LINE, MIN_OWN_WORDS, OWN_TEXT_KINDS } from '../src/lib/ads-config.ts';
import { PART_MIN_PRICES, SUPPLIER_MIN_AWARDS } from '../src/lib/index-policy.ts';
import { adProblems, inspectHtml, ownWords } from './lib/ad-checks.mjs';

const BASE = (process.argv[2] || 'https://nsnexplorer.com').replace(/\/$/, '');
const ITEM_SAMPLE = 30;
const problems = [];
const notes = [];
const fail = (m) => problems.push(m);

async function get(path) {
  const url = path.startsWith('http') ? path.replace('https://nsnexplorer.com', BASE) : `${BASE}${path}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { redirect: 'manual', headers: { 'User-Agent': 'nsn-verify-live/1' } });
      const text = res.status >= 300 && res.status < 400 ? '' : await res.text();
      if (res.status === 503 && attempt < 3) throw new Error('503');
      return { status: res.status, text, location: res.headers.get('location') };
    } catch (err) {
      if (attempt === 3) return { status: 0, text: '', error: String(err) };
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

async function checkPage(path, expect = {}) {
  const r = await get(path);
  if (r.status !== (expect.status ?? 200)) {
    fail(`${path}: status ${r.status}${r.location ? ` -> ${r.location}` : ''}, expected ${expect.status ?? 200}`);
    return null;
  }
  const f = inspectHtml(r.text);
  if (expect.kind && f.kind !== expect.kind) fail(`${path}: kind ${f.kind}, expected ${expect.kind}`);
  if (expect.noindex !== undefined && f.noindex !== expect.noindex) fail(`${path}: robots "${f.robots}", expected ${expect.noindex ? 'noindex' : 'index'}`);
  for (const p of adProblems(f)) fail(`${path}: ${p}`);
  if (!f.noindex && f.kind && OWN_TEXT_KINDS.includes(f.kind)) {
    const w = ownWords(r.text);
    if (w < MIN_OWN_WORDS) fail(`${path}: ${w} words of its own text (needs ${MIN_OWN_WORDS})`);
  }
  return f;
}

async function locs(path) {
  const r = await get(path);
  if (r.status !== 200) {
    fail(`${path}: status ${r.status}`);
    return [];
  }
  return [...r.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); }));
}

// ads.txt ------------------------------------------------------------------------------------------
{
  const r = await get('/ads.txt');
  const lines = r.text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (r.status !== 200 || lines.length !== 1 || lines[0] !== ADS_TXT_LINE) fail(`/ads.txt: ${r.status} ${JSON.stringify(lines)}`);
}

// Fixed page types -----------------------------------------------------------------------------------
const fixed = [
  ['/', 'home', false], ['/catalog/', 'hub', false], ['/browse/', 'hub', false], ['/agencies/', 'hub', false],
  ['/open/', 'hub', false], ['/services/', 'hub', false], ['/guides/', 'hub', false], ['/supplier/', 'hub', false],
  ['/guides/what-is-an-nsn/', 'guide', false], ['/compare/', 'tool', false], ['/lookup/', 'tool', false],
  ['/about/', 'about', false], ['/methodology/', 'methodology', false], ['/contact/', 'contact', false],
  ['/privacy/', 'legal', false], ['/terms/', 'legal', false], ['/search/', 'search', true],
  ['/watchlist/', 'account', true], ['/fsc/5331/', 'listing', false], ['/group/53/', 'listing', false],
];
for (const [p, kind, noindex] of fixed) await checkPage(p, { kind, noindex });
await checkPage('/nsn-verify-live-no-such-page/', { status: 404, kind: 'not-found', noindex: true });

// Index policy against real rows ----------------------------------------------------------------------
const NOT_CEILING = `NOT COALESCE(pp.source = 'dibbs_award' AND upper(substr(pp.award_ref, 9, 1)) IN ('D', 'G', 'A') AND position('-' in pp.award_ref) = 0, false)`;
if (process.env.DATABASE_URL) {
  const { default: pg } = await import('pg');
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await db.connect();
  const one = async (sql) => (await db.query(sql)).rows[0] ?? null;
  try {
    await db.query(`SET statement_timeout = '60s'`);
    const dash = (n) => `${n.slice(0, 4)}-${n.slice(4, 6)}-${n.slice(6, 9)}-${n.slice(9)}`;
    const rich = await one(`SELECT pp.nsn FROM pub.price_points pp WHERE ${NOT_CEILING} GROUP BY pp.nsn HAVING count(*) >= ${PART_MIN_PRICES + 2} ORDER BY pp.nsn LIMIT 1`);
    const thin = await one(`SELECT n.nsn FROM pub.nsns n JOIN pub.fsc f ON f.fsc = n.fsc WHERE f.render_depth <> 'excluded' AND NOT EXISTS (SELECT 1 FROM pub.price_points pp WHERE pp.nsn = n.nsn) ORDER BY n.nsn LIMIT 1`);
    const richSup = await one(`SELECT pp.cage FROM pub.price_points pp WHERE pp.cage ~ '^[A-Z0-9]{5}$' AND ${NOT_CEILING} GROUP BY pp.cage HAVING count(*) >= ${SUPPLIER_MIN_AWARDS + 5} ORDER BY count(*) DESC LIMIT 1`);
    const thinSup = await one(`SELECT pp.cage FROM pub.price_points pp WHERE pp.cage ~ '^[A-Z0-9]{5}$' AND ${NOT_CEILING} GROUP BY pp.cage HAVING count(*) = 1 ORDER BY pp.cage LIMIT 1`);
    const openSol = await one(`SELECT s.sol_number FROM pub.solicitations s WHERE s.status = 'open' AND s.return_by >= CURRENT_DATE + 2 AND s.sol_number ~ '^[A-Za-z0-9-]+$' AND EXISTS (SELECT 1 FROM pub.price_points pp WHERE pp.nsn = s.nsn AND ${NOT_CEILING}) ORDER BY s.sol_number LIMIT 1`);
    const bareSol = await one(`SELECT s.sol_number FROM pub.solicitations s WHERE s.status = 'open' AND s.return_by >= CURRENT_DATE + 2 AND s.sol_number ~ '^[A-Za-z0-9-]+$' AND NOT EXISTS (SELECT 1 FROM pub.price_points pp WHERE pp.nsn = s.nsn) ORDER BY s.sol_number LIMIT 1`);
    // A well-formed part number that is not in the catalog (Search Console still crawls retired ones).
    const retired = (await db.query(`SELECT x FROM unnest(ARRAY['5331002348769','5310010567262','5310012798939','1234567890123']) x WHERE NOT EXISTS (SELECT 1 FROM pub.nsns n WHERE n.nsn::text = x) LIMIT 1`)).rows[0]?.x;
    if (rich) await checkPage(`/nsn/${dash(rich.nsn)}/`, { kind: 'item', noindex: false });
    if (thin) await checkPage(`/nsn/${dash(thin.nsn)}/`, { kind: 'item', noindex: true });
    if (richSup) await checkPage(`/supplier/${richSup.cage}/`, { kind: 'item', noindex: false });
    if (thinSup) await checkPage(`/supplier/${thinSup.cage}/`, { kind: 'item', noindex: true });
    if (openSol) await checkPage(`/solicitation/${openSol.sol_number}/`, { kind: 'item', noindex: false });
    if (bareSol) await checkPage(`/solicitation/${bareSol.sol_number}/`, { kind: 'item', noindex: true });
    if (retired) {
      const r = await get(`/nsn/${dash(retired)}/`);
      if (r.status !== 410) fail(`/nsn/${dash(retired)}/ (not in the catalog): status ${r.status}, expected 410`);
      else if (!/name="nsn:page" content="not-found"/.test(r.text)) fail(`/nsn/${dash(retired)}/: 410 without the not-found page`);
    }
  } finally {
    await db.end();
  }
} else notes.push('DATABASE_URL not set: rich/thin/retired checks skipped');
await checkPage('/fsc/5331/page/2/', { kind: 'listing', noindex: true });

// Sitemaps -----------------------------------------------------------------------------------------------
const index = await locs('/sitemap.xml');
if (!index.some((u) => /sitemap-\d+\.xml$/.test(u))) fail('sitemap.xml lists no static sitemap');
if (!index.some((u) => /sitemap-nsn-\d+\.xml$/.test(u))) fail('sitemap.xml lists no part sitemap');
if (!index.some((u) => /sitemap-entities(-\d+)?\.xml$/.test(u))) fail('sitemap.xml lists no entity sitemap');
const listed = [];
const counts = {};
for (const sm of index) {
  const urls = await locs(new URL(sm).pathname);
  counts[new URL(sm).pathname] = urls.length;
  if (/sitemap-\d+\.xml$/.test(sm)) for (const u of urls) listed.push(u);
  else {
    const step = Math.max(1, Math.floor(urls.length / ITEM_SAMPLE));
    for (let i = 0; i < urls.length; i += step) listed.push(urls[i]);
  }
}
notes.push(`sitemap files: ${JSON.stringify(counts)}`);
await pool(listed, 6, async (url) => {
  const p = new URL(url).pathname;
  const r = await get(p);
  if (r.status !== 200) return fail(`sitemap lists ${p}: status ${r.status}`);
  const f = inspectHtml(r.text);
  if (f.noindex) fail(`sitemap lists a noindex page: ${p}`);
  for (const x of adProblems(f)) fail(`${p}: ${x}`);
  if (f.kind && OWN_TEXT_KINDS.includes(f.kind)) {
    const w = ownWords(r.text);
    if (w < MIN_OWN_WORDS) fail(`${p}: ${w} words of its own text (needs ${MIN_OWN_WORDS})`);
  }
});
notes.push(`checked ${listed.length} sitemap URLs`);

console.log(notes.map((n) => `note: ${n}`).join('\n'));
if (problems.length) {
  console.error(`\nverify-live ${BASE}: ${problems.length} problem(s)\n` + problems.slice(0, 200).map((p) => `  - ${p}`).join('\n'));
  process.exit(1);
}
console.log(`verify-live ${BASE}: all checks passed`);
