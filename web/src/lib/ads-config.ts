// The advertising switch file: the one place that holds the AdSense publisher id, the flag for
// in-page ad units, the ad unit slot ids and the page-kind rule that decides which pages load the
// AdSense script. Nothing else in the site source may contain a publisher id; public/ads.txt
// carries the same digits and ads.test.ts keeps the two in step. scripts/verify-build.mjs (in the
// build command) and scripts/verify-live.mjs (after every deploy) check built and live HTML
// against this file.
//
// Account: pub-9671575911691889 (pfouge@gmail.com). The goldprice.org network's id must never
// appear in this repo; ads.test.ts fails if it does.
//
// Now: the site is in AdSense review. Indexable content pages carry the google-adsense-account
// meta and the AdSense script; no ad shows (AD_UNITS_ON is false) and every ad consent signal
// defaults to denied (layouts/BaseLayout.astro). Going live is the separate draft pull request
// "HOLD until AdSense shows Ready".
//
// Keep this file free of imports: node --test loads it directly.

/** "ca-pub-" + 16 digits. Empty string switches every tag off. */
export const ADSENSE_CLIENT = 'ca-pub-9671575911691889';

/** The exact line public/ads.txt must hold. */
export const ADS_TXT_LINE = `google.com, ${ADSENSE_CLIENT.replace(/^ca-/, '')}, DIRECT, f08c47fec0942fa0`;

/** In-page ad units. Off until AdSense shows the site as Ready (Approval status, not Ads.txt). */
export const AD_UNITS_ON = false;

/** AdSense ad unit ids (Ads > By ad unit), one unit per position so earnings report by position. */
export const AD_SLOTS = {
  top: '5881576041', // nsn_top, display
  mid: '3737582259', // nsn_mid, display
  low: '1460396564', // nsn_low, display
  article: '7006955455', // nsn_article, in-article
  multiplex: '4891928008', // nsn_multiplex, multiplex
} as const;

export type AdPosition = keyof typeof AD_SLOTS;

/** The only label Google allows above a unit besides "Sponsored Links". */
export const AD_LABEL = 'Advertisements';

/** Never more than this many in-page units on one page. */
export const MAX_UNITS_PER_PAGE = 4;

/**
 * What a page is, for the ad rules. Every BaseLayout page declares one; it is written into the
 * page as <meta name="nsn:page"> so the verifiers check built and live HTML without guessing from
 * the URL.
 */
export type PageKind =
  | 'home'
  | 'hub' // section landing pages: catalog, price history, agencies, open demand, services, guides index, supplier leaderboard
  | 'listing' // class, group, open-demand class and service category lists
  | 'topic' // one agency
  | 'item' // one part, solicitation or supplier
  | 'guide'
  | 'tool' // compare, bulk lookup
  | 'about'
  | 'methodology'
  | 'legal'
  | 'contact'
  | 'search'
  | 'not-found'
  | 'embed'
  | 'account';

/** Page kinds that never carry the ad tag, whatever their content. */
export const NO_AD_KINDS: readonly PageKind[] = ['legal', 'contact', 'search', 'not-found', 'embed', 'account'];

/** Page kinds whose own text must reach the floor below when indexable (verifiers). */
export const OWN_TEXT_KINDS: readonly PageKind[] = ['home', 'hub', 'listing', 'topic', 'guide', 'tool'];

/** "About 200 words" of a page's own text: body minus header, nav, footer, links, buttons, forms, scripts. */
export const MIN_OWN_WORDS = 180;

/**
 * Whether a page loads the AdSense script and the google-adsense-account meta: indexable content
 * pages only (home included), never the kinds above and never a noindex page.
 */
export function adTagAllowed(kind: PageKind, indexable: boolean): boolean {
  return indexable && !NO_AD_KINDS.includes(kind);
}

/** Whether in-page units may render (the tag must load there too). */
export function adUnitsAllowed(kind: PageKind, indexable: boolean): boolean {
  return AD_UNITS_ON && adTagAllowed(kind, indexable);
}
