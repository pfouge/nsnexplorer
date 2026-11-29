// Build-time data loader. Reads pub.* from Postgres via DATABASE_URL.
// This module is the ONLY place the web layer talks to the database.
//
// Hard requirement (web-spec.md "Data honesty rules"): the build MUST fail if
// any price_point selected for rendering has a null/empty source_url. The
// database schema already enforces NOT NULL, but we re-check here so the
// build fails loudly and specifically if that invariant is ever violated
// (e.g. by an empty-string source_url, which NOT NULL does not catch).

import type pgTypes from 'pg';
import { buildThumbnail } from './diagram';
import {
  type FscConfig, type NsnRecord, type PricePointRecord, type ContractActionRecord,
  type AgencyRecord, type PartNumberRecord, type SolicitationRecord,
  parseCharacteristics, slugify, assertSourceUrl, NSN_WITH_AMSC_SELECT, mapNsnRow, toDashedNsn,
} from './shared';
import { compareByClosing, mapServiceNotice, type ServiceNotice, type ServiceNoticeRow } from './services';
import { nomen } from './seo-copy';
import { techDocsKind } from './open-signals';
import { STANDARD_CAGES } from './standard-refs';
import { SAM_DUPES_CTE, SOLS_ONCE_SQL } from './sol-twin';
import { CAGE_RE, SOL_NUMBER_RE } from './entity';
import type { FiscalYearRow } from './agency-profile';
import { AGENCY_PROFILE_SQL, type AgencyProfileRowKind } from './agency-profile-sql';
import { foldCalendarRows } from './viz-open';
import type { DailyStatRow, FreshnessSource, GroupDemandRow, TapeItem, TileInput } from './viz-site';
import type { RepeatRow, StateCount, WeekCount, WinnerRow } from './viz-class';
import type { ClassActionSummary } from './class-actions';
import { loadContractActions } from './class-actions-db';
import { NOT_CEILING_PRICE_POINT_SQL, NOT_CONTRACT_CEILING_SQL } from './contract-ceiling';
import { indexablePartSql, indexableSupplierSql } from './index-policy';

export * from './shared';
export type { ServiceNotice } from './services';

// `pg` is loaded lazily so this module can sit in the same bundle chunk as
// the pure helpers without dragging a Node-only driver into the Cloudflare
// Pages Function (which renders /nsn/* and /api/* at request time and never
// calls fetchSiteData).
export async function openPool(): Promise<pgTypes.Pool> {
  const { default: pg } = await import('pg');
  // At most 4 connections: the session pooler's 15 are shared with the ingest
  // lanes and Hyperdrive (see shared/db.mjs).
  const pool = new pg.Pool({ connectionString: DATABASE_URL, ssl: sslFor(DATABASE_URL), max: Number(process.env.DB_POOL_MAX) || 4 });
  // The build's summaries over pub.contract_actions took 80 to 117 s each on
  // 2026-11-15 and passed the role's 120 s statement_timeout once the table
  // grew (three failed builds). The session pooler keeps a SET for the life of
  // the connection, so give the build 15 minutes per statement.
  pool.on('connect', (client) => {
    client.query("SET statement_timeout = '900s'").catch(() => {});
  });
  return pool;
}

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgresql://root@127.0.0.1:5432/gpx';

// Hosted Postgres (Supabase Session pooler, port 5432, used by the GitHub
// Actions build) requires TLS; the local dev database does not offer it.
function sslFor(connectionString: string): { rejectUnauthorized: false } | undefined {
  const host = new URL(connectionString).hostname;
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  return local ? undefined : { rejectUnauthorized: false };
}

/** Per-class aggregates for the "Market view" charts, computed once in SQL. */
export interface ClassViz {
  repeat: RepeatRow[];
  weekly: WeekCount[];
  winners: { top: WinnerRow[]; suppliers: number; total: number } | null;
  states: StateCount[];
}

/**
 * Aggregates behind the charts, one grouped SQL query per feature (see
 * loadVizData). `today` is the database's CURRENT_DATE so every "N days from
 * now" on a page agrees with the SQL that selected the rows.
 */
export interface SiteViz {
  today: string;
  /** earliest issued_on of any solicitation on record, ISO, or null */
  earliestSolicitation: string | null;
  tape: TapeItem[];
  freshness: FreshnessSource[];
  tiles: TileInput;
  dailyStats: DailyStatRow[];
  groups: GroupDemandRow[];
  /** 30 daily counts of open product solicitations by return_by, per class and for all ('*') */
  closing: Map<string, number[]>;
  byClass: Map<string, ClassViz>;
}

/** What one agency buys, from USAspending rows in pub.contract_actions (DIBBS rows and rows without an agency excluded). */
export interface AgencyProfile {
  agencyId: number;
  actions: number;
  /** Sum of obligation, including negative de-obligations. */
  obligated: number;
  recipients: number;
  classes: number;
  firstDate: string | null;
  lastDate: string | null;
  /** Ascending by fiscal year; only years with at least one action. */
  byFiscalYear: FiscalYearRow[];
  topRecipients: { name: string; uei: string | null; cage: string | null; actions: number; obligated: number }[];
  topClasses: { psc: string; name: string | null; actions: number; obligated: number }[];
  recent: {
    actionDate: string | null; recipientName: string | null; cage: string | null; psc: string | null; obligation: number | null;
    description: string | null; piid: string | null; sourceUrl: string;
  }[];
}

export interface SiteData {
  viz: SiteViz;
  deepFscs: FscConfig[];
  nsns: NsnRecord[];
  nsnByNsn: Map<string, NsnRecord>;
  nsnsByFsc: Map<string, NsnRecord[]>;
  partNumbersByNsn: Map<string, PartNumberRecord[]>;
  pricePointsByNsn: Map<string, PricePointRecord[]>;
  contractActionsByNsn: Map<string, ContractActionRecord[]>;
  /**
   * Class-level contract actions (psc is a catalog class, raw.nsn is not a catalog NSN),
   * summarised in SQL per class: count, obligation sum, the newest 25 rows, USAspending
   * counts per fiscal year and the slim rows the class pulse reads. Classes without such
   * rows are absent. See lib/class-actions.ts.
   */
  contractActionSummaryByFsc: Map<string, ClassActionSummary>;
  /** ids of the NSN-attached contract actions (the CSV queries exclude them to get the class-level rows). */
  contractActionNsnIds: number[];
  agencies: AgencyRecord[];
  purchasesByAgency: Map<number, (PricePointRecord & { nsn: string; itemName: string | null })[]>;
  /** Contract-action profile per agency id (USAspending rows only). Agencies without such rows are absent. */
  agencyProfiles: Map<number, AgencyProfile>;
  /**
   * ALL solicitations (every status), keyed by NSN, newest first
   * (COALESCE(return_by, issued_on) DESC). Spans ALL FSCs, not just deep
   * ones. This is the per-NSN demand record — open AND closed.
   */
  solicitationsByNsn: Map<string, SolicitationRecord[]>;
  /** Flat list of all open solicitations (status = 'open'), closing-soonest first. */
  openSolicitations: SolicitationRecord[];
  /** Open-only solicitations grouped by FSC, for open-count reads. */
  openByFsc: Map<string, { fsc: string; name: string | null; solicitations: SolicitationRecord[] }>;
  /**
   * ALL solicitations (every status) grouped by FSC, newest first — the
   * history browse that powers /open/[fsc]/'s "Closed" and "All" filters.
   */
  solicitationsByFsc: Map<string, { fsc: string; name: string | null; solicitations: SolicitationRecord[] }>;
  /** Distinct, non-null NSN codes that have at least one open solicitation. */
  openNsnCodes: string[];
  /**
   * Catalog metadata (item name, characteristics, AMC/AMSC) for every NSN
   * that has ANY solicitation on record (open or closed), even when it sits
   * outside the deep-FSC gate (nsnByNsn only covers deep FSCs). Lets
   * solicitation cards render a thumbnail/material/competition read even
   * when the NSN's FSC isn't rendered deep. Superset of the old "open NSNs
   * only" set — the name is kept for API stability.
   */
  openNsnByNsn: Map<string, NsnRecord>;
  /**
   * Part numbers that may BE a standard sheet or specification (MS, AN, NAS, MIL-*, federal specs, or any number under a
   * government standards CAGE) for every NSN in nsnByNsn or openNsnByNsn. A pre-filtered subset of pub.part_numbers
   * used only to flag cards with a "Standard drawing" badge (lib/standard-refs.ts decides); not the part-number list.
   */
  standardPartNumbersByNsn: Map<string, { partNumber: string; cage: string | null }[]>;
  /**
   * Open SAM.gov SERVICE notices (letter-coded PSC, or no code), closing
   * soonest first. Separate from the parts lane above, which drops letter
   * codes on purpose; this feeds /services/.
   */
  serviceNotices: ServiceNotice[];
  /** Keyed by category letter ('J'); 'other' = no usable code. */
  serviceNoticesByCategory: Map<string, ServiceNotice[]>;
  /** Keyed by 2-digit supply group, equipment-service notices only. */
  serviceNoticesByFsg: Map<string, ServiceNotice[]>;
  /**
   * Earliest day (ISO) with at least 200 DIBBS award rows in pub.contract_actions,
   * or null. DIBBS awards are only dense from then on, so "no award found"
   * claims are limited to solicitations returning on or after it.
   */
  awardCoverageFrom: string | null;
  stats: {
    totalNsns: number;
    totalPurchases: number;   // rows in pub.price_points (real unit prices)
    totalDollars: number;     // dollars across those priced purchases
    totalActions: number;     // indexed contract actions (obligation totals)
    totalObligated: number;   // dollars across those actions
    openSolicitationsCount: number; // rows in pub.solicitations with status = 'open'
    openClosingSoon: number;        // open solicitations with return_by within 7 days
    openTotalQuantity: number;      // sum of quantity across open solicitations
    totalSolicitations: number;     // ALL rows in pub.solicitations, every status
    closedSolicitationsCount: number; // rows in pub.solicitations with status != 'open'
  };
}

let cachedNsnCodes: Promise<string[]> | null = null;

/**
 * Every 13-digit NSN the on-demand /nsn/ route will serve whose class is not
 * excluded, ordered by NSN. Kept out of SiteData on purpose (80k+ strings the
 * other pages never need); only the NSN sitemap files read it.
 */
export function loadNsnSitemapCodes(): Promise<string[]> {
  if (!cachedNsnCodes) {
    cachedNsnCodes = (async () => {
      const pool = await openPool();
      try {
        const res = await pool.query<{ nsn: string }>(
          // Only part pages that pass lib/index-policy.ts: the others are noindex.
          `SELECT n.nsn FROM pub.nsns n JOIN pub.fsc f ON f.fsc = n.fsc
           LEFT JOIN (SELECT pp.nsn, count(*)::int AS c FROM pub.price_points pp
                      WHERE ${NOT_CEILING_PRICE_POINT_SQL} GROUP BY pp.nsn) p ON p.nsn = n.nsn
           LEFT JOIN (SELECT s.nsn, count(*)::int AS c FROM pub.solicitations s GROUP BY s.nsn) s ON s.nsn = n.nsn
           WHERE f.render_depth <> 'excluded'
             AND ${indexablePartSql('COALESCE(p.c, 0)', 'COALESCE(s.c, 0)')}
           ORDER BY n.nsn`
        );
        return res.rows.map((r) => r.nsn);
      } finally {
        await pool.end();
      }
    })();
  }
  return cachedNsnCodes;
}

let cachedEntityPaths: Promise<string[]> | null = null;

/**
 * Canonical paths of the on-demand entity pages that belong in a sitemap:
 * /supplier/<CAGE>/ for every supplier with at least one indexed award, and
 * /solicitation/<number>/ for every solicitation that is open today. Suppliers
 * first (by CAGE), then solicitations (by number). Only the entity sitemap
 * files read it.
 */
export function loadEntitySitemapPaths(): Promise<string[]> {
  if (!cachedEntityPaths) {
    cachedEntityPaths = (async () => {
      const pool = await openPool();
      try {
        const [sup, sols] = await Promise.all([
          // Suppliers that pass lib/index-policy.ts isIndexableSupplier (priced purchases, ceilings excluded).
          pool.query<{ cage: string }>(
            `SELECT pp.cage FROM pub.price_points pp WHERE pp.cage IS NOT NULL AND ${NOT_CEILING_PRICE_POINT_SQL}
             GROUP BY pp.cage HAVING ${indexableSupplierSql('count(*)')} ORDER BY pp.cage`
          ),
          pool.query<{ sol_number: string }>(
            // Open, and the part has a priced purchase (lib/index-policy.ts isIndexableSolicitation).
            `SELECT s.sol_number FROM pub.solicitations s
             WHERE s.status = 'open' AND (s.return_by IS NULL OR s.return_by >= CURRENT_DATE)
               AND EXISTS (SELECT 1 FROM pub.price_points pp WHERE pp.nsn = s.nsn AND ${NOT_CEILING_PRICE_POINT_SQL})
             ORDER BY s.sol_number`
          ),
        ]);
        return [
          ...sup.rows.filter((r) => CAGE_RE.test(r.cage)).map((r) => `/supplier/${r.cage}/`),
          ...sols.rows.filter((r) => SOL_NUMBER_RE.test(r.sol_number)).map((r) => `/solicitation/${r.sol_number}/`),
        ];
      } finally {
        await pool.end();
      }
    })();
  }
  return cachedEntityPaths;
}

let cached: Promise<SiteData> | null = null;

export function loadSiteData(): Promise<SiteData> {
  if (!cached) cached = fetchSiteData();
  return cached;
}

async function fetchSiteData(): Promise<SiteData> {
  const pool = await openPool();
  try {
    const fscRes = await pool.query<{ fsc: string; name: string; fsg: string; render_depth: string }>(
      // Every non-excluded category (migration 0005 retired the deep/shallow
      // gate; the name deepFscs is kept for API stability).
      `SELECT fsc, name, fsg, render_depth FROM pub.fsc WHERE render_depth <> 'excluded' AND fsc ~ '^[0-9]{4}$' ORDER BY fsc`
    );
    const deepFscs: FscConfig[] = fscRes.rows.map((r) => ({
      fsc: r.fsc,
      name: r.name,
      fsg: r.fsg,
      renderDepth: r.render_depth,
    }));
    const fscCodes = deepFscs.map((f) => f.fsc);

    const nsnByNsn = new Map<string, NsnRecord>();
    const nsnsByFsc = new Map<string, NsnRecord[]>();
    for (const f of deepFscs) nsnsByFsc.set(f.fsc, []);

    if (fscCodes.length > 0) {
      const nsnRes = await pool.query(
        `${NSN_WITH_AMSC_SELECT} WHERE n.fsc = ANY($1) ORDER BY n.nsn`,
        [fscCodes]
      );
      for (const r of nsnRes.rows) {
        const rec = mapNsnRow(r);
        nsnByNsn.set(rec.nsn, rec);
        const list = nsnsByFsc.get(rec.fsc);
        if (list) list.push(rec);
      }
    }
    const nsns = [...nsnByNsn.values()];
    const nsnCodes = nsns.map((n) => n.nsn);

    // Manufacturer part-number cross-references (FLIS / PUB LOG), with the
    // supplier name when the CAGE is known.
    const partNumbersByNsn = new Map<string, PartNumberRecord[]>();
    if (nsnCodes.length > 0) {
      const pnRes = await pool.query(
        `SELECT pn.nsn, pn.part_number, pn.cage, pn.source, pn.source_url, s.name AS supplier_name
         FROM pub.part_numbers pn
         LEFT JOIN pub.suppliers s ON s.cage = pn.cage
         WHERE pn.nsn = ANY($1)
         ORDER BY pn.part_number`,
        [nsnCodes]
      );
      for (const r of pnRes.rows) {
        const rec: PartNumberRecord = {
          partNumber: r.part_number,
          cage: r.cage,
          supplierName: r.supplier_name,
          source: r.source,
          sourceUrl: assertSourceUrl(r.source_url, `part_numbers ${r.nsn}/${r.part_number}`),
        };
        if (!partNumbersByNsn.has(r.nsn)) partNumbersByNsn.set(r.nsn, []);
        partNumbersByNsn.get(r.nsn)!.push(rec);
      }
    }

    const pricePointsByNsn = new Map<string, PricePointRecord[]>();
    let totalPurchases = 0;
    let totalDollars = 0;
    const agencyMap = new Map<number, AgencyRecord>();
    const purchasesByAgency = new Map<
      number,
      (PricePointRecord & { nsn: string; itemName: string | null })[]
    >();

    if (nsnCodes.length > 0) {
      const ppRes = await pool.query(
        `SELECT pp.id, pp.nsn, pp.awarded_on, pp.unit_price, pp.quantity, pp.total_value,
                pp.cage, s.name AS supplier_name, s.city AS supplier_city, s.state AS supplier_state,
                pp.agency_id, ag.name AS agency_name, ag.abbreviation AS agency_abbr,
                pp.sol_number, pp.award_ref, pp.source, pp.source_url, pp.ingested_at
         FROM pub.price_points pp
         LEFT JOIN pub.suppliers s ON s.cage = pp.cage
         LEFT JOIN pub.agencies ag ON ag.agency_id = pp.agency_id
         WHERE pp.nsn = ANY($1)
           AND ${NOT_CEILING_PRICE_POINT_SQL}
         ORDER BY pp.nsn, pp.awarded_on`,
        [nsnCodes]
      );
      for (const r of ppRes.rows) {
        const sourceUrl = assertSourceUrl(
          r.source_url,
          `price_points.id=${r.id} nsn=${r.nsn}`
        );
        const rec: PricePointRecord = {
          id: Number(r.id),
          nsn: r.nsn,
          awardedOn: new Date(r.awarded_on).toISOString().slice(0, 10),
          unitPrice: Number(r.unit_price),
          quantity: r.quantity !== null ? Number(r.quantity) : null,
          totalValue: r.total_value !== null ? Number(r.total_value) : null,
          cage: r.cage,
          supplierName: r.supplier_name,
          supplierCity: r.supplier_city,
          supplierState: r.supplier_state,
          agencyId: r.agency_id !== null ? Number(r.agency_id) : null,
          agencyName: r.agency_name,
          agencyAbbr: r.agency_abbr,
          solNumber: r.sol_number,
          awardRef: r.award_ref,
          source: r.source,
          sourceUrl,
          ingestedAt: new Date(r.ingested_at).toISOString(),
        };
        if (!pricePointsByNsn.has(rec.nsn)) pricePointsByNsn.set(rec.nsn, []);
        pricePointsByNsn.get(rec.nsn)!.push(rec);
        totalPurchases += 1;
        totalDollars += rec.totalValue ?? rec.unitPrice * (rec.quantity ?? 1);

        if (rec.agencyId !== null) {
          if (!agencyMap.has(rec.agencyId)) {
            agencyMap.set(rec.agencyId, {
              agencyId: rec.agencyId,
              name: rec.agencyName ?? `Agency ${rec.agencyId}`,
              abbreviation: rec.agencyAbbr,
              slug: slugify(rec.agencyName ?? `agency-${rec.agencyId}`),
            });
          }
          if (!purchasesByAgency.has(rec.agencyId)) purchasesByAgency.set(rec.agencyId, []);
          const nsnRecord = nsnByNsn.get(rec.nsn);
          purchasesByAgency
            .get(rec.agencyId)!
            .push({ ...rec, nsn: rec.nsn, itemName: nsnRecord?.itemName ?? null });
        }
      }
    }

    // Demand history board: ALL solicitations (every status) across the
    // ENTIRE catalog. NOT gated by render_depth='deep' — demand can land on
    // any FSC, including ones the historic priced catalog doesn't render.
    // Rows are never deleted; closed RFQs stick around as status
    // expired/cancelled/awarded, so this is a growing record of federal
    // demand, not just a live board.
    const solicitationsByNsn = new Map<string, SolicitationRecord[]>();
    const openByFsc = new Map<
      string,
      { fsc: string; name: string | null; solicitations: SolicitationRecord[] }
    >();
    const solicitationsByFsc = new Map<
      string,
      { fsc: string; name: string | null; solicitations: SolicitationRecord[] }
    >();
    const openNsnCodesSet = new Set<string>();
    const allSolNsnCodesSet = new Set<string>();
    let openClosingSoon = 0;
    let openTotalQuantity = 0;
    let closedSolicitationsCount = 0;
    const closingSoonCutoff = new Date();
    closingSoonCutoff.setUTCDate(closingSoonCutoff.getUTCDate() + 7);

    const solRes = await pool.query(
      // Open means open TODAY: a row still flagged 'open' whose return_by has
      // passed (i.e. NOT (return_by IS NULL OR return_by >= CURRENT_DATE)) is
      // reported as 'expired' so it is neither listed nor counted as open.
      // award_found: a DIBBS award shares the solicitation's purchaseRequest, or
      // a DIBBS award for the same NSN is dated on/after its return_by. Built
      // from CTEs on distinct keys (a correlated EXISTS timed out in production).
      // sam_dupes (sol-twin.ts): a SAM.gov notice that is the twin of a DIBBS row. The DIBBS row stands for the pair:
      // the notice is left out below when drop_sam, and the DIBBS row carries a link to it (alsoOn).
      // The DIBBS award rows are read once (dibbs_awards, served by the partial index of
      // migration 0022) and feed both award_pr and award_nsn.
      `WITH dibbs_awards AS MATERIALIZED (
         SELECT ca.raw ->> 'purchaseRequest' AS pr_raw, ca.raw ->> 'nsn' AS nsn, ca.action_date
         FROM pub.contract_actions ca
         WHERE ca.award_uid LIKE 'DIBBS%'
       ), award_pr AS (
         SELECT DISTINCT btrim(d.pr_raw) AS pr
         FROM dibbs_awards d
         WHERE btrim(COALESCE(d.pr_raw, '')) <> ''
       ), award_nsn AS (
         SELECT d.nsn, max(d.action_date) AS last_award
         FROM dibbs_awards d
         WHERE d.nsn IS NOT NULL
         GROUP BY d.nsn
       ), ${SAM_DUPES_CTE}
       SELECT s.sol_number, s.nsn, s.fsc, f.name AS fsc_name, f.render_depth AS fsc_depth, s.nomenclature,
              s.quantity, s.unit_of_issue, s.issued_on, s.return_by,
              CASE WHEN s.status = 'open' AND s.return_by < CURRENT_DATE THEN 'expired' ELSE s.status END AS status,
              s.setaside, s.buyer_office, s.source, s.source_url, n.item_name,
              s.raw ->> 'techDocs' AS tech_docs,
              (apr.pr IS NOT NULL
               OR (an.last_award IS NOT NULL AND s.return_by IS NOT NULL AND an.last_award >= s.return_by)) AS award_found,
              COALESCE(sds.drop_sam, false) AS drop_sam,
              COALESCE(sdd.sam_number, sds.dibbs_number) AS twin_number,
              CASE WHEN sdd.sam_number IS NOT NULL THEN 'sam_gov' WHEN sds.sam_number IS NOT NULL THEN 'dibbs_rfq' END AS twin_source,
              COALESCE(sdd.sam_url, sds.dibbs_url) AS twin_url
       FROM pub.solicitations s
       LEFT JOIN pub.nsns n ON n.nsn = s.nsn
       LEFT JOIN pub.fsc f ON f.fsc = s.fsc
       LEFT JOIN award_pr apr ON apr.pr = btrim(s.raw ->> 'purchaseRequest')
       LEFT JOIN award_nsn an ON an.nsn = s.nsn
       LEFT JOIN sam_dupes sds ON sds.sam_number = s.sol_number
       LEFT JOIN sam_dupes sdd ON sdd.dibbs_number = s.sol_number
       ORDER BY COALESCE(s.return_by, s.issued_on) DESC NULLS LAST, s.sol_number`
    );
    // Open lane excludes service PSCs: a non-null fsc must be a 4-digit class
    // and not 'excluded' in pub.fsc (same rule as the catalog query above).
    // Rows with a NULL fsc keep their existing treatment.
    // A SAM.gov notice that is the twin of a DIBBS row is not listed or counted a second time (drop_sam).
    const solRows = solRes.rows.filter(
      (r) =>
        r.drop_sam !== true &&
        (r.fsc === null || r.fsc === undefined || (/^[0-9]{4}$/.test(String(r.fsc)) && r.fsc_depth !== 'excluded'))
    );
    const allSolicitations: SolicitationRecord[] = solRows.map((r) => {
      const returnBy = r.return_by ? new Date(r.return_by).toISOString().slice(0, 10) : null;
      const rec: SolicitationRecord = {
        solNumber: r.sol_number,
        nsn: r.nsn,
        fsc: r.fsc,
        nomenclature: r.nomenclature,
        itemName: r.item_name,
        quantity: r.quantity !== null ? Number(r.quantity) : null,
        unitOfIssue: r.unit_of_issue,
        issuedOn: r.issued_on ? new Date(r.issued_on).toISOString().slice(0, 10) : null,
        returnBy,
        status: r.status,
        setaside: r.setaside,
        buyerOffice: r.buyer_office,
        techDocs: techDocsKind(r.tech_docs),
        awardFound: r.award_found === true,
        source: r.source,
        sourceUrl: assertSourceUrl(r.source_url, `solicitations.sol_number=${r.sol_number}`),
        ...(r.twin_number
          ? { alsoOn: { source: r.twin_source, solNumber: r.twin_number, sourceUrl: assertSourceUrl(r.twin_url, `solicitations.sol_number=${r.twin_number} (twin)`) } }
          : {}),
      };

      if (rec.nsn) {
        if (!solicitationsByNsn.has(rec.nsn)) solicitationsByNsn.set(rec.nsn, []);
        solicitationsByNsn.get(rec.nsn)!.push(rec);
        allSolNsnCodesSet.add(rec.nsn);
        if (rec.status === 'open') openNsnCodesSet.add(rec.nsn);
      }
      if (rec.fsc) {
        if (!solicitationsByFsc.has(rec.fsc)) {
          solicitationsByFsc.set(rec.fsc, { fsc: rec.fsc, name: r.fsc_name ?? null, solicitations: [] });
        }
        solicitationsByFsc.get(rec.fsc)!.solicitations.push(rec);
        if (rec.status === 'open') {
          if (!openByFsc.has(rec.fsc)) {
            openByFsc.set(rec.fsc, { fsc: rec.fsc, name: r.fsc_name ?? null, solicitations: [] });
          }
          openByFsc.get(rec.fsc)!.solicitations.push(rec);
        }
      }
      if (rec.status !== 'open') {
        closedSolicitationsCount += 1;
      } else {
        if (rec.returnBy && new Date(rec.returnBy) <= closingSoonCutoff) openClosingSoon += 1;
        openTotalQuantity += rec.quantity ?? 0;
      }

      return rec;
    });
    const totalSolicitations = allSolicitations.length;
    // Open-only subset, closing-soonest first (return_by ascending) — the
    // /open/ storefront and closing-soon board depend on this ordering,
    // distinct from the newest-first order of allSolicitations above.
    const openSolicitations: SolicitationRecord[] = allSolicitations
      .filter((s) => s.status === 'open')
      .sort((a, b) => {
        if (a.returnBy === b.returnBy) return a.solNumber.localeCompare(b.solNumber);
        if (a.returnBy === null) return 1;
        if (b.returnBy === null) return -1;
        return a.returnBy.localeCompare(b.returnBy);
      });
    const openNsnCodes = [...openNsnCodesSet];
    const allSolNsnCodes = [...allSolNsnCodesSet];

    // Catalog metadata for every NSN with ANY solicitation on record (open
    // or closed), independent of the deep-FSC gate, so solicitation cards
    // can render a thumbnail/material/competition read even when the NSN's
    // FSC isn't part of the deep-rendered catalog.
    const openNsnByNsn = new Map<string, NsnRecord>();
    if (allSolNsnCodes.length > 0) {
      const openNsnRes = await pool.query(
        `${NSN_WITH_AMSC_SELECT} WHERE n.nsn = ANY($1) ORDER BY n.nsn`,
        [allSolNsnCodes]
      );
      for (const r of openNsnRes.rows) {
        const rec = mapNsnRow(r);
        openNsnByNsn.set(rec.nsn, rec);
      }
    }

    // Candidate standard-sheet part numbers for the "Standard drawing" card badge (one extra query, build time).
    const standardPartNumbersByNsn = new Map<string, { partNumber: string; cage: string | null }[]>();
    const stdNsnCodes = [...new Set([...nsnCodes, ...allSolNsnCodes])];
    if (stdNsnCodes.length > 0) {
      const stdRes = await pool.query(
        `SELECT pn.nsn, pn.part_number, pn.cage
         FROM pub.part_numbers pn
         WHERE pn.nsn = ANY($1)
           AND (pn.cage = ANY($2) OR pn.part_number ~* '^(MS|AN|NAS|NASM|NAM|AS|MIL-|DOD-|FF-|GG-|HH-|KK-|LL-|MM-|NN-|PPP-|QQ-|RR-|SS-|TT-|UU-|VV-|WW-|ZZ-|A-A-)')
         ORDER BY pn.nsn, pn.part_number`,
        [stdNsnCodes, [...STANDARD_CAGES]]
      );
      for (const r of stdRes.rows) {
        const list = standardPartNumbersByNsn.get(r.nsn) ?? [];
        list.push({ partNumber: r.part_number, cage: r.cage });
        standardPartNumbersByNsn.set(r.nsn, list);
      }
    }

    // Build-time coverage check: how many open NSNs get a thumbnail drawing
    // from the FSC archetypes in diagram.ts, and which FSCs are still bare.
    // Log-only (guarded so a bad characteristics blob can never fail the
    // build) — this just tracks archetype coverage as new part-family
    // generators are added to diagram.ts.
    try {
      const fscCoverage = new Map<string, { has: number; total: number }>();
      let hasDrawing = 0;
      let withCharacteristics = 0;
      for (const rec of openNsnByNsn.values()) {
        const chars = parseCharacteristics(rec.characteristics);
        if (chars.length > 0) withCharacteristics += 1;
        const thumb = rec.fsc ? buildThumbnail(chars, rec.fsc, rec.itemName) : null;
        const bucket = fscCoverage.get(rec.fsc) ?? { has: 0, total: 0 };
        bucket.total += 1;
        if (thumb) {
          bucket.has += 1;
          hasDrawing += 1;
        }
        fscCoverage.set(rec.fsc, bucket);
      }
      const totalOpen = openNsnByNsn.size;
      const pct = totalOpen > 0 ? ((hasDrawing / totalOpen) * 100).toFixed(1) : '0.0';
      const topFscs = [...fscCoverage.entries()]
        .sort((a, b) => b[1].total - a[1].total)
        .slice(0, 15)
        .map(([fscCode, v]) => `${fscCode}=${v.has}/${v.total}`)
        .join(', ');
      console.log(
        `DRAWING-COVERAGE solicitations: ${hasDrawing} / ${totalOpen} NSNs with any solicitation (${pct}%); ` +
          `with-characteristics: ${withCharacteristics}; top FSCs: ${topFscs}`
      );
    } catch (err) {
      console.warn('DRAWING-COVERAGE: coverage check failed (non-fatal)', err);
    }

    // Open service notices from SAM.gov: letter-coded (service PSC) or
    // uncoded rows, open today. Only the fields the /services/ pages need are
    // selected, not the whole raw record.
    const svcRes = await pool.query<ServiceNoticeRow>(
      `SELECT s.sol_number, s.nomenclature, s.fsc, s.setaside, s.buyer_office,
              s.issued_on, s.return_by, s.source_url,
              s.raw ->> 'naicsCode' AS naics,
              s.raw ->> 'type' AS notice_type,
              s.raw ->> 'typeOfSetAsideDescription' AS setaside_desc,
              s.raw -> 'placeOfPerformance' -> 'state' ->> 'code' AS state
       FROM pub.solicitations s
       WHERE s.source = 'sam_gov' AND s.status = 'open'
         AND (s.return_by IS NULL OR s.return_by >= CURRENT_DATE)
         AND (s.fsc IS NULL OR s.fsc ~ '^[A-Za-z]')`
    );
    const serviceNotices: ServiceNotice[] = svcRes.rows
      .map((r) => {
        assertSourceUrl(r.source_url, `solicitations.sol_number=${r.sol_number} (service notice)`);
        return mapServiceNotice(r);
      })
      .sort(compareByClosing);
    const serviceNoticesByCategory = new Map<string, ServiceNotice[]>();
    const serviceNoticesByFsg = new Map<string, ServiceNotice[]>();
    for (const n of serviceNotices) {
      if (!serviceNoticesByCategory.has(n.category)) serviceNoticesByCategory.set(n.category, []);
      serviceNoticesByCategory.get(n.category)!.push(n);
      if (n.fsg) {
        if (!serviceNoticesByFsg.has(n.fsg)) serviceNoticesByFsg.set(n.fsg, []);
        serviceNoticesByFsg.get(n.fsg)!.push(n);
      }
    }

    const coverageRow = (
      await pool.query<{ coverage_from: string | null }>(
        `SELECT min(day)::text AS coverage_from FROM (
           SELECT action_date AS day FROM pub.contract_actions
           WHERE award_uid LIKE 'DIBBS%' AND action_date IS NOT NULL
           GROUP BY action_date HAVING count(*) >= 200
         ) d`
      )
    ).rows[0];
    const awardCoverageFrom = coverageRow?.coverage_from ?? null;

    const agencyProfiles = await loadAgencyProfiles(pool);
    // Agencies are known from price points OR from contract actions: on production
    // price_points.agency_id is empty, so the contract actions are the only source.
    for (const [id, p] of agencyProfiles) {
      if (!agencyMap.has(id)) {
        agencyMap.set(id, {
          agencyId: id,
          name: p.name ?? `Agency ${id}`,
          abbreviation: p.abbreviation,
          slug: slugify(p.name ?? `agency-${id}`),
        });
      }
    }

    const viz = await loadVizData(pool);

    // Contract actions: NSN-attached rows whole, class-level rows summarised in SQL
    // (after loadVizData because the pulse look-back is anchored on viz.today).
    const {
      contractActionsByNsn,
      nsnActionIds: contractActionNsnIds,
      summaryByFsc: contractActionSummaryByFsc,
      totalActions,
      totalObligated,
    } = await loadContractActions(pool, { nsnCodes, fscCodes, today: viz.today });

    return {
      viz,
      deepFscs,
      nsns,
      nsnByNsn,
      nsnsByFsc,
      partNumbersByNsn,
      pricePointsByNsn,
      contractActionsByNsn,
      contractActionSummaryByFsc,
      contractActionNsnIds,
      agencies: [...agencyMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
      purchasesByAgency,
      agencyProfiles: new Map([...agencyProfiles].map(([id, { name: _n, abbreviation: _a, ...rest }]) => [id, rest])),
      solicitationsByNsn,
      openSolicitations,
      openByFsc,
      solicitationsByFsc,
      openNsnCodes,
      openNsnByNsn,
      standardPartNumbersByNsn,
      serviceNotices,
      serviceNoticesByCategory,
      serviceNoticesByFsg,
      awardCoverageFrom,
      stats: {
        totalNsns: nsns.length,
        totalPurchases,
        totalDollars,
        totalActions,
        totalObligated,
        openSolicitationsCount: openSolicitations.length,
        openClosingSoon,
        openTotalQuantity,
        totalSolicitations,
        closedSolicitationsCount,
      },
    };
  } finally {
    await pool.end();
  }
}


// ---------------------------------------------------------------------------
// Agency profiles: USAspending contract actions per buying agency. ONE statement for ALL
// agencies (AGENCY_PROFILE_SQL: one read of pub.contract_actions feeds all five summaries; no
// per-agency round trips, no correlated subqueries). DIBBS rows carry no agency and are excluded.

async function loadAgencyProfiles(
  pool: pgTypes.Pool
): Promise<Map<number, AgencyProfile & { name: string | null; abbreviation: string | null }>> {
  const res = await pool.query(AGENCY_PROFILE_SQL);
  const out = new Map<number, AgencyProfile & { name: string | null; abbreviation: string | null }>();
  // Rows arrive grouped by kind (totals first), then by agency, then in each summary's own order.
  for (const r of res.rows) {
    const kind = r.kind as AgencyProfileRowKind;
    if (kind === 'totals') {
      out.set(Number(r.agency_id), {
        agencyId: Number(r.agency_id),
        name: r.name,
        abbreviation: r.abbreviation,
        actions: Number(r.actions),
        obligated: Number(r.obligated),
        recipients: Number(r.recipients),
        classes: Number(r.classes),
        firstDate: r.first_date,
        lastDate: r.last_date,
        byFiscalYear: [],
        topRecipients: [],
        topClasses: [],
        recent: [],
      });
      continue;
    }
    const p = out.get(Number(r.agency_id));
    if (kind === 'fy') {
      const fy = Number(r.fy);
      p?.byFiscalYear.push({ fy, actions: Number(r.actions), obligated: Number(r.obligated) });
    } else if (kind === 'recipients') {
      p?.topRecipients.push({
        name: r.name, uei: r.uei, cage: r.cage, actions: Number(r.actions), obligated: Number(r.obligated),
      });
    } else if (kind === 'classes') {
      p?.topClasses.push({
        psc: r.psc, name: r.name, actions: Number(r.actions), obligated: Number(r.obligated),
      });
    } else if (kind === 'recent') {
      p?.recent.push({
        actionDate: r.action_date,
        recipientName: r.recipient_name,
        cage: r.cage,
        psc: r.psc,
        obligation: r.obligation !== null ? Number(r.obligation) : null,
        description: r.description,
        piid: r.piid,
        sourceUrl: assertSourceUrl(r.source_url, `contract_actions agency=${r.agency_id} piid=${r.piid}`),
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Chart aggregates. Every feature is one grouped query; the pages only look
// results up by class. "Open" = status 'open' and not past its return_by.
// "Product" = a 4-digit class that is not excluded (the open lane's rule).

const OPEN_NOW = `s.status = 'open' AND (s.return_by IS NULL OR s.return_by >= CURRENT_DATE)`;
const PRODUCT = `s.fsc ~ '^[0-9]{4}$' AND COALESCE(f.render_depth, '') <> 'excluded'`;
const NOT_EXCLUDED_JOIN = `LEFT JOIN pub.fsc f ON f.fsc = s.fsc`;

async function loadVizData(pool: pgTypes.Pool): Promise<SiteViz> {
  const iso = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

  const tiles = (
    await pool.query(
      // The tile definitions are exactly those of db/freshness.mjs recordDailyStats.
      `SELECT CURRENT_DATE::text AS today,
         (SELECT count(*) FROM ${SOLS_ONCE_SQL} s
            WHERE s.status = 'open' AND (s.return_by IS NULL OR s.return_by >= CURRENT_DATE)
              AND (s.fsc IS NULL OR s.fsc ~ '^[0-9]{4}$'))::int AS open,
         (SELECT max(issued_on)::text FROM pub.solicitations WHERE source = 'dibbs_rfq') AS posted_on,
         (SELECT count(*) FROM pub.solicitations s
            WHERE s.source = 'dibbs_rfq' AND s.issued_on >= CURRENT_DATE - 7)::int AS posted,
         (SELECT count(*) FROM ${SOLS_ONCE_SQL} s
            WHERE s.status = 'open' AND s.return_by >= CURRENT_DATE AND s.return_by < CURRENT_DATE + 7
              AND (s.fsc IS NULL OR s.fsc ~ '^[0-9]{4}$'))::int AS closing7,
         -- Contract ceilings are a contract's maximum value, not money spent: left out of the dollars.
         (SELECT coalesce(sum(ca.obligation), 0) FROM pub.contract_actions ca
            WHERE ca.award_uid LIKE 'DIBBS-%' AND ca.action_date >= CURRENT_DATE - 7
              AND ${NOT_CONTRACT_CEILING_SQL})::float8 AS awards7,
         (SELECT min(issued_on)::text FROM pub.solicitations) AS earliest`
    )
  ).rows[0];

  let dailyStats: DailyStatRow[] = [];
  try {
    const ds = await pool.query(
      `SELECT day::text AS day, open_solicitations, posted, closing_7d, award_dollars_7d::float8 AS awards
       FROM pub.daily_stats ORDER BY day DESC LIMIT 90`
    );
    dailyStats = ds.rows
      .map((r) => ({ day: r.day as string, open: Number(r.open_solicitations), posted: Number(r.posted), closing7: Number(r.closing_7d), awards7: Number(r.awards) }))
      .reverse();
  } catch (err) {
    // The trend is optional: without the snapshot table the tiles show numbers only.
    console.warn('viz: pub.daily_stats unavailable, trend lines skipped', (err as Error).message);
  }

  const tapeRes = await pool.query(
    `SELECT s.fsc, s.nsn, n.item_name, s.nomenclature, s.quantity, s.issued_on::text AS issued_on, s.return_by::text AS return_by, s.source
     FROM pub.solicitations s
     LEFT JOIN pub.nsns n ON n.nsn = s.nsn ${NOT_EXCLUDED_JOIN}
     WHERE s.source = 'dibbs_rfq' AND ${OPEN_NOW} AND s.nsn IS NOT NULL AND ${PRODUCT}
     ORDER BY s.issued_on DESC NULLS LAST, s.sol_number
     LIMIT 24`
  );
  const tape: TapeItem[] = tapeRes.rows.map((r) => ({
    fsc: r.fsc,
    name: nomen(r.item_name ?? r.nomenclature),
    quantity: r.quantity !== null ? Number(r.quantity) : null,
    issuedOn: iso(r.issued_on),
    returnBy: iso(r.return_by),
    source: r.source,
    nsn: toDashedNsn(r.nsn),
  }));

  // Same SQL as db/freshness.mjs SOURCES; the limits are those sources' limits.
  // The contract_actions maxima read partial indexes of migration 0022 instead of the whole table: the
  // DIBBS one repeats award_uid LIKE 'DIBBS%' (implied by 'DIBBS-%') so the planner can match that index.
  const fresh = async (sql: string): Promise<string | null> => {
    const r = await pool.query<{ t: Date | null }>(sql);
    return r.rows[0]?.t ? new Date(r.rows[0].t).toISOString() : null;
  };
  const freshDefs: { key: string; label: string; limitHours: number; cadence: string; customerFacing?: boolean; sql: string }[] = [
    { key: 'dibbs_rfq', label: 'DIBBS solicitations', limitHours: 48, cadence: 'updates daily', sql: `SELECT max(last_seen_at) AS t FROM pub.solicitations WHERE source = 'dibbs_rfq'` },
    { key: 'sam_gov', label: 'SAM.gov notices', limitHours: 48, cadence: 'updates daily', sql: `SELECT max(last_seen_at) AS t FROM pub.solicitations WHERE source = 'sam_gov'` },
    { key: 'dibbs_awards', label: 'DIBBS awards and prices', limitHours: 120, cadence: 'updates on business days', sql: `SELECT max(ingested_at) AS t FROM pub.contract_actions WHERE award_uid LIKE 'DIBBS%' AND award_uid LIKE 'DIBBS-%'` },
    { key: 'publog', label: 'PUB LOG specs', limitHours: 48, cadence: 'updates nightly', sql: `SELECT max(updated_at) FILTER (WHERE characteristics IS NOT NULL) AS t FROM pub.nsns` },
    { key: 'usaspending', label: 'USAspending', limitHours: 336, cadence: 'publishes in bursts', sql: `SELECT max(ingested_at) AS t FROM pub.contract_actions WHERE award_uid NOT LIKE 'DIBBS-%'` },
    // Supplier profile lanes: listed so /data/freshness.json carries them, but never drawn by the
    // home/footer strip (FreshnessStrip only renders its own five keys) and never a failure.
    { key: 'sam_entities', label: 'SAM.gov supplier registrations', limitHours: 24 * 40, cadence: 'updates monthly', customerFacing: false, sql: `SELECT max(synced_at) AS t FROM pub.supplier_sam` },
    { key: 'supplier_web', label: 'Supplier website profiles', limitHours: 72, cadence: 'updates daily', customerFacing: false, sql: `SELECT max(fetched_at) AS t FROM pub.supplier_web` },
  ];
  const freshness: FreshnessSource[] = [];
  for (const d of freshDefs) {
    let lastLanded: string | null = null;
    try {
      lastLanded = await fresh(d.sql);
    } catch (err) {
      // An internal lane's table may not exist yet on a database that has not run migration 0011;
      // that must never fail a build. The customer-facing sources still throw.
      if (d.customerFacing !== false) throw err;
    }
    if (lastLanded) freshness.push({ key: d.key, label: d.label, lastLanded, limitHours: d.limitHours, cadence: d.cadence, ...(d.customerFacing === false ? { customerFacing: false } : {}) });
  }

  const groups: GroupDemandRow[] = (
    await pool.query(
      `SELECT left(s.fsc, 2) AS fsg, count(*)::int AS open,
              count(*) FILTER (WHERE s.return_by >= CURRENT_DATE AND s.return_by < CURRENT_DATE + 7)::int AS closing7
       FROM ${SOLS_ONCE_SQL} s ${NOT_EXCLUDED_JOIN}
       WHERE ${OPEN_NOW} AND ${PRODUCT}
       GROUP BY 1 ORDER BY 2 DESC, 1`
    )
  ).rows.map((r) => ({ fsg: r.fsg, open: Number(r.open), closing7: Number(r.closing7) }));

  const closingRows = (
    await pool.query(
      `SELECT s.fsc, (s.return_by - CURRENT_DATE)::int AS d, count(*)::int AS n
       FROM ${SOLS_ONCE_SQL} s ${NOT_EXCLUDED_JOIN}
       WHERE ${OPEN_NOW} AND ${PRODUCT} AND s.return_by >= CURRENT_DATE AND s.return_by < CURRENT_DATE + 30
       GROUP BY 1, 2`
    )
  ).rows;
  const closingBy = new Map<string, { d: number; n: number }[]>();
  const closingAll: { d: number; n: number }[] = [];
  for (const r of closingRows) {
    const row = { d: Number(r.d), n: Number(r.n) };
    if (!closingBy.has(r.fsc)) closingBy.set(r.fsc, []);
    closingBy.get(r.fsc)!.push(row);
    closingAll.push(row);
  }
  const closing = new Map<string, number[]>([['*', foldCalendarRows(closingAll)]]);
  for (const [fsc, rows] of closingBy) closing.set(fsc, foldCalendarRows(rows));

  const byClass = new Map<string, ClassViz>();
  const cls = (fsc: string): ClassViz => {
    let c = byClass.get(fsc);
    if (!c) byClass.set(fsc, (c = { repeat: [], weekly: [], winners: null, states: [] }));
    return c;
  };

  // Most re-bought: per NSN, solicitations issued in the last 12 months (any
  // status), kept when the item came up at least twice and ranks in the top 7
  // of its class by count or by total quantity.
  const repeatRes = await pool.query(
    `WITH g AS (
       SELECT s.fsc, s.nsn, count(*)::int AS n, coalesce(sum(s.quantity), 0)::float8 AS qty,
              (array_agg(s.nomenclature ORDER BY s.issued_on DESC NULLS LAST))[1] AS nomenclature
       FROM pub.solicitations s ${NOT_EXCLUDED_JOIN}
       WHERE s.nsn IS NOT NULL AND ${PRODUCT} AND s.issued_on >= CURRENT_DATE - INTERVAL '12 months'
       GROUP BY s.fsc, s.nsn HAVING count(*) >= 2
     ), r AS (
       SELECT g.*, row_number() OVER (PARTITION BY fsc ORDER BY n DESC, qty DESC, nsn) AS rn_n,
                   row_number() OVER (PARTITION BY fsc ORDER BY qty DESC, n DESC, nsn) AS rn_q
       FROM g
     )
     SELECT r.fsc, r.nsn, r.n, r.qty, r.nomenclature, nn.item_name
     FROM r LEFT JOIN pub.nsns nn ON nn.nsn = r.nsn
     WHERE r.rn_n <= 7 OR r.rn_q <= 7`
  );
  for (const r of repeatRes.rows) {
    cls(r.fsc).repeat.push({
      nsn: toDashedNsn(r.nsn),
      name: nomen(r.item_name ?? r.nomenclature),
      solicitations: Number(r.n),
      quantity: Number(r.qty),
    });
  }

  // Demand trend: solicitations per Monday week for the 52 most recent complete weeks.
  const weeklyRes = await pool.query(
    `SELECT s.fsc, date_trunc('week', s.issued_on)::date::text AS week, count(*)::int AS n
     FROM ${SOLS_ONCE_SQL} s ${NOT_EXCLUDED_JOIN}
     WHERE ${PRODUCT} AND s.issued_on IS NOT NULL
       AND s.issued_on >= date_trunc('week', CURRENT_DATE)::date - 364
       AND s.issued_on <  date_trunc('week', CURRENT_DATE)::date
     GROUP BY 1, 2`
  );
  for (const r of weeklyRes.rows) cls(r.fsc).weekly.push({ week: r.week, n: Number(r.n) });

  // Who wins (award dollars by supplier per class, last 12 months) and where the winning
  // suppliers are (distinct CAGEs with awards in the class over 24 months, by the state on
  // their CAGE record): ONE read of pub.contract_actions. `base` holds the non-ceiling rows of
  // the last 24 months; the 12-month winners rows are a subset of it. Rows come back with
  // kind 'w' (winners, ordered by class and rank) then 's' (states, ordered by class and state).
  // Winners: the label is the recipient name, else the CAGE from the record, else "Unidentified".
  const marketRes = await pool.query(
    `WITH base AS MATERIALIZED (
       SELECT ca.psc AS fsc, ca.raw ->> 'cage' AS cage_raw, ca.recipient_name, ca.obligation, ca.action_date
       FROM pub.contract_actions ca
       WHERE ca.psc ~ '^[0-9]{4}$' AND ca.action_date >= CURRENT_DATE - INTERVAL '24 months'
         AND ${NOT_CONTRACT_CEILING_SQL}
     ), raw AS (
       SELECT b.fsc,
              NULLIF(upper(btrim(b.cage_raw)), '') AS cage,
              NULLIF(btrim(b.recipient_name), '') AS nm,
              b.obligation
       FROM base b
       WHERE b.action_date >= CURRENT_DATE - INTERVAL '12 months' AND b.obligation IS NOT NULL
     ), g AS (
       -- One group per supplier: by CAGE when the record has one (so rows
       -- loaded before the supplier's name was known still merge), else by name.
       SELECT fsc, COALESCE(cage, 'name:' || COALESCE(nm, '')) AS k, max(cage) AS cage, max(nm) AS nm, sum(obligation) AS amt
       FROM raw GROUP BY 1, 2 HAVING sum(obligation) > 0
     ), x AS (
       SELECT g.fsc,
              COALESCE(g.nm, NULLIF(btrim(s.name), ''), CASE WHEN g.cage IS NOT NULL THEN 'CAGE ' || g.cage END, 'Unidentified supplier') AS label,
              g.amt
       FROM g LEFT JOIN pub.suppliers s ON s.cage = g.cage
     ), r AS (
       SELECT fsc, label, amt, row_number() OVER (PARTITION BY fsc ORDER BY amt DESC, label) AS rn,
              sum(amt) OVER (PARTITION BY fsc) AS total, count(*) OVER (PARTITION BY fsc) AS n
       FROM x
     ), c AS (
       SELECT b.fsc, upper(btrim(b.cage_raw)) AS cage, sum(b.obligation) AS amt
       FROM base b
       WHERE NULLIF(btrim(b.cage_raw), '') IS NOT NULL
       GROUP BY 1, 2
     )
     SELECT 'w' AS kind, fsc, label, amt::float8 AS amt, rn::int, total::float8 AS total, n::int AS n FROM r WHERE rn <= 6
     UNION ALL
     SELECT 's', c.fsc, upper(btrim(s.state)), coalesce(sum(c.amt), 0)::float8, NULL, NULL, count(*)::int
     FROM c LEFT JOIN pub.suppliers s ON s.cage = c.cage
     GROUP BY 2, 3
     ORDER BY 1 DESC, 2, 5, 3`
  );
  for (const r of marketRes.rows) {
    if (r.kind !== 'w') continue;
    const c = cls(r.fsc);
    if (!c.winners) c.winners = { top: [], suppliers: Number(r.n), total: Number(r.total) };
    c.winners.top.push({ label: r.label, amount: Number(r.amt) });
  }
  for (const r of marketRes.rows) {
    if (r.kind === 's') cls(r.fsc).states.push({ state: r.label ?? null, suppliers: Number(r.n), amount: Math.max(0, Number(r.amt)) });
  }

  return {
    today: tiles.today,
    earliestSolicitation: iso(tiles.earliest),
    tape,
    freshness,
    tiles: { open: Number(tiles.open), posted: Number(tiles.posted), postedOn: iso(tiles.posted_on), closing7: Number(tiles.closing7), awards7: Number(tiles.awards7) },
    dailyStats,
    groups,
    closing,
    byClass,
  };
}
