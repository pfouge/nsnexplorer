import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { adsEnabled, ADSENSE_CLIENT_RE } from './ads.ts';
import { ADSENSE_CLIENT, ADS_TXT_LINE, AD_LABEL, AD_UNITS_ON, AD_SLOTS, NO_AD_KINDS, adTagAllowed, adUnitsAllowed } from './ads-config.ts';
import { CONSENT_COUNTRIES, consentRequired } from './consent.ts';
import { SITE_CSP, EMBED_CSP } from './csp.ts';

const src = (rel: string) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
// A made-up id for the logic tests only (never a real publisher id): "ca-pub-" and sixteen digits.
const FAKE = 'ca-pub-' + '1234567890'.repeat(2).slice(0, 16);

// The network publisher id that must never be used on this site, split so this file's own
// text does not match a search for it.
const FORBIDDEN = 'pub-' + '7904' + '1739' + '8827' + '1272';

test('the switch file holds the one publisher id, the five slot ids and the page-kind rule; units are off', () => {
  assert.ok(ADSENSE_CLIENT_RE.test(ADSENSE_CLIENT));
  assert.notEqual(ADSENSE_CLIENT, 'ca-' + FORBIDDEN);
  assert.equal(AD_UNITS_ON, true, 'go-live: units on');
  assert.deepEqual(Object.keys(AD_SLOTS), ['top', 'mid', 'low', 'article', 'multiplex']);
  for (const v of Object.values(AD_SLOTS)) assert.match(v, /^\d{10}$/);
  assert.equal(new Set(Object.values(AD_SLOTS)).size, 5);
  assert.equal(ADS_TXT_LINE, `google.com, ${ADSENSE_CLIENT.replace(/^ca-/, '')}, DIRECT, f08c47fec0942fa0`);
  const layout = src('layouts/BaseLayout.astro');
  assert.match(layout, /import \{ ADSENSE_CLIENT, AD_UNITS_ON, type PageKind \} from '\.\.\/lib\/ads-config';/);
  assert.doesNotMatch(layout, /const ADSENSE_CLIENT/);
});

test('ads.txt is the one authorised-seller line for the same publisher id', () => {
  const txt = fs.readFileSync(new URL('../../public/ads.txt', import.meta.url), 'utf8');
  assert.equal(txt, `${ADS_TXT_LINE}\n`);
});

test('page-kind rule: indexable content pages only, never legal, contact, search, not-found, embed or account', () => {
  for (const k of ['home', 'hub', 'listing', 'topic', 'item', 'guide', 'tool', 'about', 'methodology'] as const) {
    assert.equal(adTagAllowed(k, true), true, k);
    assert.equal(adTagAllowed(k, false), false, `${k} noindex`);
  }
  for (const k of NO_AD_KINDS) assert.equal(adTagAllowed(k, true), false, k);
  assert.deepEqual([...NO_AD_KINDS].sort(), ['account', 'contact', 'embed', 'legal', 'not-found', 'search']);
  assert.equal(adUnitsAllowed('home', true), AD_UNITS_ON);
});

test('an empty or malformed client never enables ads, whatever the page is', () => {
  for (const client of ['', 'pub-1234567890123456', 'ca-pub-123', 'ca-pub-12345678901234567', ' ' + FAKE]) {
    for (const prod of [true, false]) for (const noindex of [false, true, 'follow'] as const) {
      assert.equal(adsEnabled({ client, prod, kind: 'home', noindex }), false);
    }
  }
  assert.ok(ADSENSE_CLIENT_RE.test(FAKE));
});

test('with an id: production only, allowed kinds only, never noindex', () => {
  assert.equal(adsEnabled({ client: FAKE, prod: true, kind: 'guide', noindex: false }), true);
  assert.equal(adsEnabled({ client: FAKE, prod: true, kind: 'item', noindex: undefined }), true);
  assert.equal(adsEnabled({ client: FAKE, prod: false, kind: 'guide', noindex: false }), false);
  assert.equal(adsEnabled({ client: FAKE, prod: true, kind: 'legal', noindex: false }), false);
  assert.equal(adsEnabled({ client: FAKE, prod: true, kind: 'item', noindex: true }), false);
  assert.equal(adsEnabled({ client: FAKE, prod: true, kind: 'listing', noindex: 'follow' }), false);
});

test('every BaseLayout page declares a kind, the expected one, and no page passes the old ads prop', () => {
  const pagesDir = new URL('../pages/', import.meta.url).pathname;
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const expect: Record<string, string> = {
    'index.astro': 'home', 'about.astro': 'about', 'methodology.astro': 'methodology', 'contact.astro': 'contact',
    'privacy.astro': 'legal', 'terms.astro': 'legal', '404.astro': 'not-found', 'search.astro': 'search',
    'watchlist/index.astro': 'account', 'watchlist/shared/index.astro': 'account',
    'nsn/[nsn].astro': 'item', 'solicitation/[sol].astro': 'item', 'supplier/[cage].astro': 'item',
  };
  for (const f of walk(pagesDir).filter((x) => x.endsWith('.astro'))) {
    const t = fs.readFileSync(f, 'utf8');
    if (!t.includes('<BaseLayout')) continue;
    const r = path.relative(pagesDir, f).split(path.sep).join('/');
    const m = t.match(/<BaseLayout kind="([a-z-]+)"/);
    assert.ok(m, `${r} declares no kind`);
    if (expect[r]) assert.equal(m![1], expect[r], r);
    if (r.startsWith('guides/') && r !== 'guides/index.astro') assert.equal(m![1], 'guide', r);
    assert.doesNotMatch(t, /<BaseLayout[^>]*\bads=/s, `${r} passes the removed ads prop`);
  }
  assert.match(src('layouts/BaseLayout.astro'), /<meta name="nsn:page" content=\{kind\} \/>/);
  assert.match(src('layouts/EmbedLayout.astro'), /<meta name="nsn:page" content="embed" \/>/);
});

test('ad slots: prop named position, label exactly "Advertisements", units only where the layout allows them', () => {
  const slot = src('components/AdSlot.astro');
  assert.match(slot, /interface Props \{ position: AdPosition/);
  assert.match(slot, /adUnits === true/);
  assert.match(slot, /<p class="ad-label">\{AD_LABEL\}<\/p>/);
  assert.equal(AD_LABEL, 'Advertisements');
  const pagesDir = new URL('../', import.meta.url).pathname;
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of walk(pagesDir).filter((x) => x.endsWith('.astro'))) {
    const t = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(t, /<AdSlot slot=/, `${f}: Astro reserves "slot"`);
    for (const m of t.matchAll(/<table[\s\S]*?<\/table>/g)) assert.ok(!m[0].includes('<AdSlot'), `${f}: ad slot inside a table`);
    assert.ok((t.match(/<AdSlot /g) ?? []).length <= 2 || f.endsWith('BaseLayout.astro'), `${f}: at most two in-page slots (the layout adds two)`);
  }
});

test('the publisher id appears only in the switch file and ads.txt, and the network id nowhere in the repo', () => {
  const repo = new URL('../../../', import.meta.url).pathname;
  const skip = new Set(['node_modules', '.git', 'dist', '.astro', '.wrangler']);
  const walk = (d: string): string[] =>
    fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (skip.has(e.name) ? [] : walk(path.join(d, e.name))) : [path.join(d, e.name)]));
  const own = ADSENSE_CLIENT.replace(/^ca-/, '');
  for (const f of walk(repo)) {
    if (!/\.(astro|ts|mjs|js|cjs|txt|json|css|html|md|yml|yaml|sql|sh|py|toml|jsonc)$/.test(f)) continue;
    const t = fs.readFileSync(f, 'utf8');
    assert.ok(!t.includes(FORBIDDEN), `${f} contains the network publisher id`);
    const ids = t.match(/pub-\d{16}/g) ?? [];
    if (f.endsWith(`lib${path.sep}ads-config.ts`) || f.endsWith(`public${path.sep}ads.txt`)) assert.deepEqual([...new Set(ids)], [own], f);
    else if (!f.endsWith('ads.test.ts')) assert.deepEqual(ids.filter((x) => x !== own), [], `${f} contains another publisher id`);
  }
});

test('CSP opens every fetch directive to https: and keeps the injection and framing guards', () => {
  for (const csp of [SITE_CSP, EMBED_CSP]) {
    const d = Object.fromEntries(csp.split(';').map((x) => x.trim()).filter(Boolean).map((x) => { const [k, ...v] = x.split(/\s+/); return [k, v]; }));
    for (const k of ['script-src', 'style-src', 'img-src', 'font-src', 'connect-src', 'frame-src', 'media-src']) assert.ok(d[k]?.includes('https:'), `${k} allows https:`);
    assert.ok(d['script-src'].includes("'unsafe-inline'") && d['script-src'].includes("'unsafe-eval'"));
    assert.deepEqual(d['object-src'], ["'none'"]);
    assert.deepEqual(d['base-uri'], ["'self'"]);
    assert.ok(d['form-action'].includes("'self'"));
    assert.ok(d['frame-ancestors']);
    assert.ok('upgrade-insecure-requests' in d);
  }
});

test('consent regions: 27 EU states plus IS, LI, NO, GB, CH, shared with /api/region.json', () => {
  const eu = 'AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE'.split(' ');
  assert.equal(eu.length, 27);
  assert.deepEqual([...CONSENT_COUNTRIES].sort(), [...eu, 'IS', 'LI', 'NO', 'GB', 'CH'].sort());
  assert.ok(consentRequired('DE') && consentRequired('gb') && consentRequired(null) && consentRequired('XX'));
  assert.ok(!consentRequired('US') && !consentRequired('SG'));
  assert.match(src('pages/api/region.json.ts'), /from '..\/..\/lib\/consent'/);
});

test('Consent Mode v2 defaults sit above every Google tag: ad signals granted outside the consent regions unless GPC, all four denied inside them', () => {
  const layout = src('layouts/BaseLayout.astro');
  const def = layout.indexOf("gtag('consent', 'default'");
  const def2 = layout.indexOf("gtag('consent', 'default'", def + 1);
  assert.ok(def > 0 && def2 > def);
  assert.equal(layout.match(/gtag\('consent', 'default'/g)?.length, 2);
  for (const marker of ['googletagmanager.com/gtag/js', 'adsbygoogle.js', 'google-adsense-account', "gtag('config'"]) assert.ok(layout.indexOf(marker) > def2, `${marker} comes after the defaults`);
  // 1: worldwide, no region key: the three advertising signals follow Global Privacy Control
  const world = layout.slice(def, layout.indexOf('});', def));
  for (const k of ['ad_storage', 'ad_user_data', 'ad_personalization']) assert.match(world, new RegExp(`${k}: adConsent`));
  assert.doesNotMatch(world, /region|analytics_storage/);
  assert.match(layout, /var adConsent = navigator\.globalPrivacyControl === true \? 'denied' : 'granted';/);
  // 2: the consent regions, all four denied
  const block = layout.slice(def2, layout.indexOf('});', def2));
  for (const k of ['ad_storage', 'ad_user_data', 'ad_personalization', 'analytics_storage']) assert.match(block, new RegExp(`${k}: 'denied'`));
  assert.match(block, /region: CONSENT_REGIONS/);
  assert.match(block, /wait_for_update: 500/);
  // nothing grants an advertising signal anywhere in the layout
  assert.doesNotMatch(layout, /ad_(storage|user_data|personalization): 'granted'/);
  // inline first in <head>: before the theme script and the SEO tags
  assert.ok(def < layout.indexOf('<SEO ') && def < layout.indexOf("localStorage.getItem('theme')"), 'consent defaults run first in head');
  // exactly one config call: one page view per page
  assert.equal(layout.match(/gtag\('config'/g)?.length, 1);
});

test('the privacy page describes advertising as it runs', () => {
  const p = src('pages/privacy.astro');
  assert.match(p, /show advertising served by Google AdSense/);
  assert.match(p, /Third-party vendors, including Google, use cookies to serve ads/);
  assert.match(p, /"Do not consent" button/);
  assert.match(p, /Global Privacy Control/);
  assert.match(p, /policies\.google\.com\/technologies\/partner-sites/);
  assert.doesNotMatch(p, /No advertising is shown/);
});

test('footer links About, Contact, Terms and Privacy; the contact page uses the address constant and has no em dash', () => {
  const layout = src('layouts/BaseLayout.astro');
  for (const h of ['/about/', '/contact/', '/terms/', '/privacy/']) assert.ok(layout.includes(`<a href="${h}">`));
  const contact = src('pages/contact.astro');
  assert.match(contact, /CONTACT_EMAIL/);
  assert.match(contact, /NAO Parts LLC/);
  assert.ok(!contact.includes('—'));
  assert.ok(src('pages/llms.txt.ts').includes('/contact/'));
});
