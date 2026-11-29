// ad-checks.mjs: the AdSense and index rules applied to one HTML document. Shared by
// verify-build.mjs (prerendered pages) and verify-live.mjs (the live site). Run under
// node --experimental-strip-types (it imports the .ts switch file).
import { AD_LABEL, AD_UNITS_ON, ADSENSE_CLIENT, MAX_UNITS_PER_PAGE, adTagAllowed } from '../../src/lib/ads-config.ts';

/** Facts the rules care about, read from one HTML document. */
export function inspectHtml(html) {
  const meta = (name) => {
    const m = html.match(new RegExp(`<meta[^>]+name=["']${name}["'][^>]*>`, 'i'));
    return m ? ((m[0].match(/content=["']([^"']*)["']/i) || [])[1] ?? '') : null;
  };
  const kind = meta('nsn:page');
  const robots = meta('robots') ?? '';
  const tag = /<script[^>]+src=["'][^"']*pagead2\.googlesyndication\.com\/pagead\/js\/adsbygoogle\.js/i.test(html);
  const accountMeta = meta('google-adsense-account');
  const unitIdx = [...html.matchAll(/<ins\b[^>]*class=["'][^"']*adsbygoogle[^"']*["'][^>]*>/gi)].map((m) => m.index);
  const labels = [...html.matchAll(/<p class="ad-label"[^>]*>([^<]*)<\/p>/gi)].map((m) => m[1].trim());
  const unitsInTable = unitIdx.filter((i) => {
    const before = html.slice(0, i);
    return (before.match(/<table\b/gi) || []).length > (before.match(/<\/table>/gi) || []).length;
  }).length;
  const c = html.indexOf("gtag('consent', 'default'");
  const g = html.search(/googletagmanager\.com\/gtag\/js|adsbygoogle\.js|google-adsense-account/);
  const consentFirst = g === -1 || (c !== -1 && c < g);
  const wrongClient = /pub-\d{16}/.test(html) && [...html.matchAll(/pub-\d{16}/g)].some((m) => `ca-${m[0]}` !== ADSENSE_CLIENT);
  const forbidden = html.includes('pub-' + '7904' + '1739' + '8827' + '1272');
  return { kind, robots, noindex: /noindex/i.test(robots), tag, accountMeta, units: unitIdx.length, labels, unitsInTable, consentFirst, wrongClient, forbidden };
}

/** Problems with one page's ad and index markup; [] when it obeys the switch file. */
export function adProblems(f) {
  const out = [];
  if (f.forbidden) out.push('contains the goldprice.org network publisher id');
  if (f.wrongClient) out.push('contains a publisher id other than the switch file');
  if (f.kind === null) {
    if (f.tag || f.accountMeta !== null) out.push('carries the ad tag but declares no page kind');
    return out;
  }
  const allowed = adTagAllowed(f.kind, !f.noindex);
  if (f.tag !== allowed) out.push(allowed ? `ad tag missing (kind ${f.kind})` : `ad tag on a ${f.noindex ? 'noindex ' : ''}${f.kind} page`);
  if ((f.accountMeta !== null) !== f.tag) out.push('google-adsense-account meta and ad script disagree');
  if (f.accountMeta !== null && f.accountMeta !== ADSENSE_CLIENT) out.push(`google-adsense-account is ${f.accountMeta}`);
  if (!f.consentFirst) out.push('a Google tag loads before the consent defaults');
  if (!AD_UNITS_ON && f.units > 0) out.push(`${f.units} ad unit(s) render while units are off`);
  if (f.units > 0 && !f.tag) out.push('ad unit on a page without the ad tag');
  if (f.units > MAX_UNITS_PER_PAGE) out.push(`${f.units} units (max ${MAX_UNITS_PER_PAGE})`);
  if (f.unitsInTable > 0) out.push(`${f.unitsInTable} unit(s) inside a table`);
  if (f.labels.length !== f.units || f.labels.some((l) => l !== AD_LABEL)) out.push(`unit labels must read "${AD_LABEL}": ${JSON.stringify(f.labels)}`);
  return out;
}

/** Words of the page's own text: body minus header, nav, footer, links, buttons, forms, scripts. */
export function ownWords(html) {
  let b = (html.match(/<body[\s\S]*<\/body>/i) || [html])[0];
  for (const tag of ['script', 'style', 'svg', 'noscript', 'template', 'header', 'nav', 'footer', 'a', 'button', 'select', 'form', 'dialog']) {
    b = b.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}>`, 'gi'), ' ');
  }
  b = b.replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ');
  return (b.match(/[A-Za-z0-9][^\s]*/g) || []).length;
}
