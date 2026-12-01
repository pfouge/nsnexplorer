-- 0027 — Per-source "last successful run" marker (2026-12-01).
--
-- PUB LOG's freshness used max(pub.nsns.updated_at), but the DIBBS award and solicitation loads
-- upsert pub.nsns with updated_at = now() too, so PUB LOG read as fresh whenever DIBBS landed, even
-- if PUB LOG itself had stopped. Each loader that has no timestamp of its own now writes one row
-- here when it finishes; db/freshness.mjs and web/src/lib/data.ts read it.
--
--   publog   ingest/publog/load.mjs (publog-nightly), at the end of a successful run
--
-- Operational table: lives in `ops`, never read by the site except at build time.
-- db/migrate.mjs wraps this file in one transaction (no begin/commit here).

CREATE TABLE IF NOT EXISTS ops.source_runs (
  source       text PRIMARY KEY,
  last_ok_at   timestamptz NOT NULL,
  rows_touched integer
);

-- Seed: the last PUB LOG load known to have succeeded (publog-nightly run 46532080870, job
-- finished 2026-11-30 23:05 UTC), so the freshness strip has a value until the next run writes one.
INSERT INTO ops.source_runs (source, last_ok_at) VALUES ('publog', '2026-11-30T23:05:00Z')
ON CONFLICT (source) DO NOTHING;

ALTER TABLE ops.source_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ops.source_runs FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON ops.source_runs FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON ops.source_runs FROM authenticated';
  END IF;
END $$;
