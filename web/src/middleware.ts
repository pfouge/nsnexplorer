// Security headers for on-demand responses. Cloudflare Pages applies
// public/_headers to static assets only, not to Pages Function responses, so
// the request-time routes (/nsn/*, /api/*) set the same headers here. Keep
// the CSP in sync with public/_headers.
import { defineMiddleware } from 'astro:middleware';
import { EMBED_CSP, SITE_CSP, isEmbedPath } from './lib/csp';
import { isAccountPath } from './lib/account';
import { NSN_PAGE_PATH } from './lib/index-policy';
import { DbUnavailableError } from './lib/http';

const SECURITY_HEADERS: Record<string, string> = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=(), payment=(), usb=(), interest-cohort=()',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Content-Security-Policy': SITE_CSP,
};

// /embed/ pages are built to be framed by any site: same policy with
// frame-ancestors *, and no X-Frame-Options (which cannot say "any site").
const EMBED_HEADERS: Record<string, string> = Object.fromEntries(
  Object.entries(SECURITY_HEADERS).filter(([k]) => k !== 'X-Frame-Options').map(([k, v]) => [k, k === 'Content-Security-Policy' ? EMBED_CSP : v])
);

// Request-time routes that read Postgres through Hyperdrive. Hyperdrive's free
// plan allows 100,000 queries a day and then fails every query until 00:00 UTC
// (what took the site down on 2026-10-10), and a Pages Function response is
// NOT cached by Cloudflare on its own (cf-cache-status DYNAMIC). So these
// responses are put in the colo cache here, and a failed database call
// becomes a 503 with Retry-After instead of a blank 500.
// /supplier/ (the prerendered leaderboard) and /supplier/leaderboard.csv are static files and read no
// database, so only /supplier/<5-character CAGE>/ counts as a database route.
const DB_ROUTE = /^\/(nsn|solicitation)\/|^\/supplier\/[A-Za-z0-9]{5}\/?$|^\/api\/(lookup|names|nsn\/|suppliers)|^\/search\/?$/;

// Account routes (/auth/*, /api/me, /api/account/*) answer one visitor each: never put them in
// the edge cache, and mark every answer private (src/lib/account.ts holds the path rule).

// Crawlers turned away from database-backed routes (also Disallowed in
// public/robots.txt). Keep the two lists in step.
const BLOCKED_BOTS = /MJ12bot|AhrefsBot|PetalBot|Reflectionbot/i;

const unavailablePage = (): Response =>
  new Response(
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<meta name="robots" content="noindex"><title>Temporarily unavailable · NSN Explorer</title>' +
      '<body style="font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:15vh auto;padding:0 1rem">' +
      '<h1 style="font-size:1.4rem">This page is temporarily unavailable</h1>' +
      '<p>NSN Explorer could not reach its database just now. Please try again in a few minutes.</p>' +
      '<p><a href="/">Back to NSN Explorer</a></p></body></html>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '900' } }
  );

type Runtime = {
  ctx?: { waitUntil?: (p: Promise<unknown>) => void };
  env?: { ASSETS?: { fetch: (req: Request | string) => Promise<Response> } };
};

// Set by the deploy workflow (the run id); 'dev' locally.
const BUILD_ID: string = import.meta.env.PUBLIC_BUILD_ID || 'dev';

export const onRequest = defineMiddleware(async (ctx, next) => {
  const url = new URL(ctx.request.url);
  const accountRoute = isAccountPath(url.pathname);
  const dbRoute = !accountRoute && ctx.request.method === 'GET' && DB_ROUTE.test(url.pathname);
  if (dbRoute && BLOCKED_BOTS.test(ctx.request.headers.get('user-agent') ?? '')) {
    return new Response('Crawling this site is not permitted for this user agent; see /robots.txt.', {
      status: 403,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
  const edge = dbRoute ? (globalThis as { caches?: { default?: Cache } }).caches?.default : undefined;
  // The build id is part of the key: a zone purge at deploy did not clear these entries (a part page cached
  // 12 minutes before the 2026-11-16 deploy still served the old render 34 minutes later), so each deploy
  // starts with an empty cache and old entries simply expire.
  const cacheKey = new Request(url.origin + url.pathname + url.search + (url.search ? '&' : '?') + '__build=' + BUILD_ID);

  if (edge) {
    const hit = await edge.match(cacheKey).catch(() => undefined);
    if (hit) return new Response(hit.body, hit);
  }

  let res: Response;
  try {
    res = await next();
  } catch (err) {
    // A page that could not read the database (lib/http.ts DbUnavailableError), or any throw on a
    // database route, is a temporary failure: 503 with Retry-After, never a bare 500.
    res = err instanceof DbUnavailableError || dbRoute ? unavailablePage() : new Response(null, { status: 500 });
  }
  // A well-formed part URL that is not in the catalog (the part was dropped, or never had buying
  // activity) answers 410 Gone, not 404: Search Console listed hundreds of such part URLs as
  // "Not found", and 410 tells Google to drop them. The body is the site's normal not-found page.
  if (res.status === 404 && NSN_PAGE_PATH.test(url.pathname)) {
    let body: BodyInit | null = res.body;
    if (!body) {
      const assets = (ctx.locals as { runtime?: Runtime }).runtime?.env?.ASSETS;
      body = assets ? await assets.fetch(new Request(new URL('/404.html', url.origin))).then((r) => r.text()).catch(() => null) : null;
    }
    const headers = new Headers(res.headers);
    if (body !== null && !headers.has('Content-Type')) headers.set('Content-Type', 'text/html; charset=utf-8');
    if (!headers.has('Cache-Control')) headers.set('Cache-Control', 'public, s-maxage=300');
    res = new Response(body ?? 'This part is not in the NSN Explorer catalog.', { status: 410, headers });
  }
  if (dbRoute && res.status >= 500) {
    if (!res.headers.get('content-type')?.includes('json')) res = unavailablePage();
  }
  if (accountRoute) {
    res.headers.set('Cache-Control', 'private, no-store');
    res.headers.append('Vary', 'Cookie');
  }
  const embed = isEmbedPath(new URL(ctx.request.url).pathname);
  if (embed) res.headers.delete('X-Frame-Options');
  for (const [k, v] of Object.entries(embed ? EMBED_HEADERS : SECURITY_HEADERS)) {
    if (!res.headers.has(k)) res.headers.set(k, v);
  }

  // Store successful and not-found answers; Cache-Control (s-maxage) sets the lifetime.
  if (edge && (res.status === 200 || res.status === 404 || res.status === 410) && /s-maxage=/.test(res.headers.get('Cache-Control') ?? '')) {
    const put = edge.put(cacheKey, res.clone()).catch(() => {});
    (ctx.locals as { runtime?: Runtime }).runtime?.ctx?.waitUntil?.(put);
  }
  return res;
});
