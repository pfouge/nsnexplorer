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

/** Priced purchases (contract ceilings excluded) that make a supplier page indexable. */
export const SUPPLIER_MIN_AWARDS = 3;

export function isIndexableSupplier({ awards }: { awards: number }): boolean {
  return awards >= SUPPLIER_MIN_AWARDS;
}

/** SQL boolean for the supplier rule, given an integer column expression. */
export function indexableSupplierSql(awards: string): string {
  return `(${awards} >= ${SUPPLIER_MIN_AWARDS})`;
}

/**
 * Listing pages (class, group, open-demand class, service category): only page 1, unfiltered,
 * with enough items, is indexable. Later pages and filtered views are noindex, follow (and so out
 * of the static sitemap, which drops every noindex page at build time).
 */
export const LISTING_MIN_ITEMS = {
  /** Parts tracked in a federal supply class (/fsc/<code>/). */
  classParts: 5,
  /** Parts tracked in a federal supply group (/group/<fsg>/); untitled groups are never indexable. */
  groupParts: 50,
  /** Solicitations open today in a class (/open/<code>/). */
  openSolicitations: 5,
  /** Open notices in a service category (/services/<letter>/). */
  serviceNotices: 1,
} as const;

export interface ListingSignals {
  page: number;
  filtered?: boolean;
  items: number;
  minItems: number;
}

export function isIndexableListing({ page, filtered = false, items, minItems }: ListingSignals): boolean {
  return page === 1 && !filtered && items >= minItems;
}

/** A dashed NSN path, /nsn/1234-56-789-0123/ (trailing slash optional). */
export const NSN_PAGE_PATH = /^\/nsn\/\d{4}-\d{2}-\d{3}-\d{4}\/?$/;
