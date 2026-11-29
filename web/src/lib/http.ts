// http.ts: typed failures for on-demand routes.
//
// DbUnavailableError: a page could not read the database (Hyperdrive limit, timeout, pool full).
// Pages throw it; src/middleware.ts turns it into 503 with Retry-After and a short "temporarily
// unavailable" page, never a bare 500 and never an empty 200, so a crawler retries later instead of
// recording an error or indexing an empty page.
//
// Gone (410) for well-formed part URLs not in the catalog is decided in middleware.ts
// (NSN_PAGE_PATH): the route answers 404, the middleware swaps the status for 410 and keeps the
// site's normal not-found page as the body.

export class DbUnavailableError extends Error {
  constructor(where: string, cause: unknown) {
    super(`[${where}] database unavailable: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'DbUnavailableError';
  }
}
