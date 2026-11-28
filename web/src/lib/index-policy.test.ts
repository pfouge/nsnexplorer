import test from 'node:test';
import assert from 'node:assert/strict';
import { NSN_PAGE_PATH, indexablePartSql, isIndexablePart, isIndexableSolicitation } from './index-policy.ts';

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
