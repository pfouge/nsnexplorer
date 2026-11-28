// Which on-demand entity pages search engines are asked to index. Pure, so it can be unit tested;
// the NSN and solicitation pages call it for their robots meta, and the sitemap loaders in data.ts
// apply the same thresholds in SQL (INDEXABLE_PART_SQL), so a sitemap never lists a noindex page.
//
// Why (2026-11-28): AdSense refused the site for "Low value content". Google had indexed 64 of
// about 2,000 known URLs and marked hundreds of part pages "crawled, currently not indexed". Of
// 198,650 part pages in the sitemap, 146,437 had no price and 86,050 had neither a price nor a
// solicitation: template pages with nothing of their own. Pages below these thresholds stay
// reachable (noindex, follow) for visitors who search or browse to them; they are left out of
// the index and the sitemaps.

/** Priced purchases (contract ceilings excluded) that alone make a part page indexable. */
export const PART_MIN_PRICES = 3;
/** Fewer priced purchases suffice when the part also has a solicitation on record. */
export const PART_MIN_PRICES_WITH_SOLICITATION = 2;

export interface PartSignals {
  /** Price points with a unit price that are not contract ceilings. */
  pricedPurchases: number;
  /** Solicitations on record for the part, any status. */
  solicitations: number;
}

export function isIndexablePart({ pricedPurchases, solicitations }: PartSignals): boolean {
  return pricedPurchases >= PART_MIN_PRICES || (pricedPurchases >= PART_MIN_PRICES_WITH_SOLICITATION && solicitations >= 1);
}

export interface SolicitationSignals {
  /** Open today (status open and not past its return-by date). */
  open: boolean;
  /** Priced purchases on record for the solicitation's part. */
  pricedPurchases: number;
}

/** A solicitation page is indexed only while it is open and the part has a price history to show. */
export function isIndexableSolicitation({ open, pricedPurchases }: SolicitationSignals): boolean {
  return open && pricedPurchases >= 1;
}

/**
 * SQL boolean for the same part rule, given two integer column expressions. Kept beside the
 * function so the thresholds cannot drift (index-policy.test.ts checks both on the same cases).
 */
export function indexablePartSql(priced: string, sols: string): string {
  return `(${priced} >= ${PART_MIN_PRICES} OR (${priced} >= ${PART_MIN_PRICES_WITH_SOLICITATION} AND ${sols} >= 1))`;
}

/** A dashed NSN path, /nsn/1234-56-789-0123/ (trailing slash optional). */
export const NSN_PAGE_PATH = /^\/nsn\/\d{4}-\d{2}-\d{3}-\d{4}\/?$/;
