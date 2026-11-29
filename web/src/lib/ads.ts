// Advertising gate for BaseLayout. Pure so it can be unit tested; the rules live in ads-config.ts.
import { adTagAllowed, type PageKind } from './ads-config.ts';

/** "ca-pub-" followed by 16 digits. Anything else counts as not set. */
export const ADSENSE_CLIENT_RE = /^ca-pub-\d{16}$/;

export interface AdsInput {
  /** ADSENSE_CLIENT from ads-config.ts. */
  client: string;
  /** import.meta.env.PROD: never in dev builds. */
  prod: boolean;
  /** What the page is (ads-config.ts PageKind). */
  kind: PageKind;
  /** The page's noindex prop (true, 'follow' or false/undefined). */
  noindex: boolean | 'follow' | undefined;
}

/** True only for a production build with a valid publisher id on an indexable content page. */
export function adsEnabled({ client, prod, kind, noindex }: AdsInput): boolean {
  return prod && ADSENSE_CLIENT_RE.test(client) && adTagAllowed(kind, !noindex);
}
