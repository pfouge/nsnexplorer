import test from 'node:test';
import assert from 'node:assert/strict';
import { LISTING_MIN_ITEMS, NSN_PAGE_PATH, SUPPLIER_MIN_AWARDS, indexablePartSql, indexableSupplierSql, isIndexableListing, isIndexablePart, isIndexableSolicitation, isIndexableSupplier } from './index-policy.ts';
import fs from 'node:fs';

const cases: Array<[number, number, boolean]> = [
  [0, 0, false],
  [0, 5, false],
  [1, 0, false],
  [1, 3, false],
  [2, 0, false],
  [2, 1, true],
  [3, 0, true],
  [40, 0, true],
];

test('part pages: 3+ priced purchases, or 2+ with a solicitation on record', () => {
  for (const [p, s, want] of cases) assert.equal(isIndexablePart({ pricedPurchases: p, solicitations: s }), want, `${p}/${s}`);
});

test('the SQL rule gives the same answers as the function', () => {
  for (const [p, s, want] of cases) {
    const expr = indexablePartSql(String(p), String(s)).replace(/ OR /g, ' || ').replace(/ AND /g, ' && ');
    assert.equal(Function(`return ${expr}`)(), want, `${p}/${s}`);
  }
});

test('solicitation pages: open and the part has a price', () => {
  assert.equal(isIndexableSolicitation({ open: true, pricedPurchases: 1 }), true);
  assert.equal(isIndexableSolicitation({ open: true, pricedPurchases: 0 }), false);
  assert.equal(isIndexableSolicitation({ open: false, pricedPurchases: 9 }), false);
});

test('NSN page path', () => {
  assert.ok(NSN_PAGE_PATH.test('/nsn/5331-00-234-8769/'));
  assert.ok(NSN_PAGE_PATH.test('/nsn/5331-00-234-8769'));
  assert.ok(!NSN_PAGE_PATH.test('/nsn/5331002348769/'));
  assert.ok(!NSN_PAGE_PATH.test('/nsn/5331-00-234-8769.md'));
});

test('supplier pages: 3+ priced purchases; the SQL rule agrees', () => {
  for (const [a, want] of [[0, false], [1, false], [2, false], [3, true], [50, true]] as const) {
    assert.equal(isIndexableSupplier({ awards: a }), want, String(a));
    assert.equal(Function(`return ${indexableSupplierSql(String(a))}`)(), want, `sql ${a}`);
  }
  assert.equal(SUPPLIER_MIN_AWARDS, 3);
});

test('listings: page 1 only, unfiltered, with enough items', () => {
  const min = LISTING_MIN_ITEMS.openSolicitations;
  assert.equal(isIndexableListing({ page: 1, items: min, minItems: min }), true);
  assert.equal(isIndexableListing({ page: 1, items: min - 1, minItems: min }), false);
  assert.equal(isIndexableListing({ page: 2, items: 999, minItems: min }), false);
  assert.equal(isIndexableListing({ page: 1, filtered: true, items: 999, minItems: min }), false);
});

test('the page templates and the sitemap queries use the policy, not their own thresholds', () => {
  const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  assert.match(read('pages/fsc/[fsc]/[...page].astro'), /isIndexableListing\(\{ page, items: total, minItems: LISTING_MIN_ITEMS\.classParts \}\)/);
  assert.match(read('pages/open/[fsc]/[...page].astro'), /LISTING_MIN_ITEMS\.openSolicitations/);
  assert.match(read('pages/services/[category]/[...page].astro'), /LISTING_MIN_ITEMS\.serviceNotices/);
  assert.match(read('lib/browse.ts'), /BARE_GROUP_MAX_NSNS = LISTING_MIN_ITEMS\.groupParts/);
  assert.match(read('pages/supplier/[cage].astro'), /isIndexableSupplier\(\{ awards \}\)/);
  assert.match(read('pages/nsn/[nsn].astro'), /isIndexablePart\(/);
  assert.match(read('pages/solicitation/[sol].astro'), /isIndexableSolicitation\(/);
  const data = read('lib/data.ts');
  assert.match(data, /indexablePartSql\('COALESCE\(p\.c, 0\)', 'COALESCE\(s\.c, 0\)'\)/);
  assert.match(data, /HAVING \$\{indexableSupplierSql\('count\(\*\)'\)\}/);
});

test('every service category and the guides index has a three-paragraph introduction', () => {
  const intros = JSON.parse(fs.readFileSync(new URL('./service-intros.json', import.meta.url), 'utf8')) as Record<string, string[]>;
  for (const k of [...'ABCDFGHJKLMNPQRSTUVWXYZ'].concat('guides-index')) {
    assert.ok(Array.isArray(intros[k]) && intros[k].length === 3, k);
    const words = intros[k].join(' ').split(/\s+/).filter(Boolean).length;
    assert.ok(words >= 175 && words <= 215, `${k}: ${words} words`);
    assert.doesNotMatch(intros[k].join(' '), /[–—]/, `${k}: dash`);
  }
});
