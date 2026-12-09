/**
 * Pure helpers for the read-only repricer export (GET /api/repricer/export-api-key).
 * No I/O here: everything is unit-testable and side-effect free.
 */

export const REPRICER_EXPORT_DEFAULT_TAKE = 100;
export const REPRICER_EXPORT_MAX_TAKE = 500;

/** Clamp the `take` query param to 1..REPRICER_EXPORT_MAX_TAKE (default 100). */
export function parseRepricerExportTake(raw: unknown): number {
  if (raw == null || raw === '') return REPRICER_EXPORT_DEFAULT_TAKE;
  const n = Number(raw);
  if (!Number.isFinite(n)) return REPRICER_EXPORT_DEFAULT_TAKE;
  return Math.max(1, Math.min(REPRICER_EXPORT_MAX_TAKE, Math.floor(n)));
}

/** Cursor is the opaque `repricer_selected_skus.id` of the last row on the previous page (uuid). */
export function parseRepricerExportCursor(raw: unknown): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  return /^[0-9a-fA-F-]{8,64}$/.test(s) ? s : null;
}

export function parseBoolQuery(raw: unknown, fallback: boolean): boolean {
  if (raw == null || raw === '') return fallback;
  if (typeof raw !== 'string' && typeof raw !== 'boolean') return fallback;
  const s = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

export function toNumOrNull(v: unknown): number | null {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return Number(v);
  // Strings and Prisma Decimal (which implements toString()).
  const text =
    typeof v === 'string' ? v : (v as { toString(): string }).toString();
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

export function round2(n: number | null | undefined): number | null {
  if (n == null || !Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

function isoOrNull(v: unknown): string | null {
  if (v == null) return null;
  if (!(v instanceof Date) && typeof v !== 'string' && typeof v !== 'number')
    return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

type LogContextLike = {
  dryRun?: unknown;
  strategy?: unknown;
  priceReference?: unknown;
  buyBoxPrice?: unknown;
  bestOfferPrice?: unknown;
  refPrice?: unknown;
  usedOffers?: unknown;
  skipNoBuyBox?: unknown;
  gateReason?: unknown;
  unchangedReason?: unknown;
};

export type RepricerLogRowLike = {
  kind?: unknown;
  message?: unknown;
  prevPrice?: unknown;
  nextPrice?: unknown;
  context?: unknown;
  createdAt?: unknown;
  lastCheckedAt?: unknown;
};

export type OrgVatLike = {
  vatRegistrationType?: string | null;
  vatEffectiveDate?: Date | string | null;
  vatRatePct?: unknown;
  vatFlatRatePct?: unknown;
  vatCostsIncludeVat?: boolean | null;
} | null;

function ctxOf(v: unknown): LogContextLike {
  return v && typeof v === 'object' ? (v as LogContextLike) : {};
}

function strOrNull(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}

export type RepricerExportLog = {
  at: string | null;
  createdAt: string | null;
  lastCheckedAt: string | null;
  kind: string;
  message: string;
  prevPrice: number | null;
  nextPrice: number | null;
  dryRun: boolean | null;
  strategy: string | null;
  priceReference: string | null;
  buyBoxPrice: number | null;
  lowestCompetitorPrice: number | null;
  referencePrice: number | null;
  usedOffers: boolean | null;
  skipNoBuyBox: boolean | null;
  gateReason: string | null;
  holdReason: string | null;
};

/**
 * Why the engine left the price alone (null when it changed or wanted to change the price).
 * Mirrors the gates in RepricerService.runEngineForOrg.
 */
export function deriveRepricerHoldReason(
  log: RepricerLogRowLike,
): string | null {
  const kind = strOrNull(log.kind) ?? '';
  const msg = strOrNull(log.message) ?? '';
  const ctx = ctxOf(log.context);
  const gate = strOrNull(ctx.gateReason);
  if (kind === 'error') return 'error';
  if (toNumOrNull(log.nextPrice) != null) return null; // a change was applied / proposed
  if (gate && gate !== 'fee_floor_raise' && gate !== 'hypothetical')
    return gate;
  if (/smart delay/i.test(msg)) return 'smart_delay';
  if (/buy box is not FBA/i.test(msg)) return 'buy_box_not_fba';
  if (/no eligible competitor offers/i.test(msg))
    return 'no_eligible_competitors';
  if (/missing COGS/i.test(msg)) return 'missing_cogs';
  if (/suspiciously low COGS/i.test(msg)) return 'suspicious_cogs';
  if (/bounds invalid/i.test(msg)) return 'invalid_bounds';
  if (/missing current listed price/i.test(msg)) return 'missing_current_price';
  if (/no pricing rule assigned/i.test(msg)) return 'no_rule';
  if (/protected floor/i.test(msg)) return 'blocked_below_floor';
  if (/COGS missing or not believable/i.test(msg)) return 'cogs_freeze';
  const unchanged = strOrNull(ctx.unchangedReason);
  if (unchanged) return unchanged;
  if (ctx.skipNoBuyBox === true) return 'no_buy_box';
  if (/^No change|unchanged/i.test(msg)) return 'at_target';
  return null;
}

/** Whitelisted, flattened view of one repricer_logs row (never the raw context blob). */
export function summarizeRepricerLogForExport(
  row: RepricerLogRowLike | null | undefined,
): RepricerExportLog | null {
  if (!row) return null;
  const ctx = ctxOf(row.context);
  const createdAt = isoOrNull(row.createdAt);
  const lastCheckedAt = isoOrNull(row.lastCheckedAt);
  return {
    at: lastCheckedAt ?? createdAt,
    createdAt,
    lastCheckedAt,
    kind: strOrNull(row.kind) ?? '',
    message: strOrNull(row.message) ?? '',
    prevPrice: toNumOrNull(row.prevPrice),
    nextPrice: toNumOrNull(row.nextPrice),
    dryRun: typeof ctx.dryRun === 'boolean' ? ctx.dryRun : null,
    strategy: strOrNull(ctx.strategy),
    priceReference: strOrNull(ctx.priceReference),
    buyBoxPrice: toNumOrNull(ctx.buyBoxPrice),
    lowestCompetitorPrice: toNumOrNull(ctx.bestOfferPrice),
    referencePrice: toNumOrNull(ctx.refPrice),
    usedOffers: typeof ctx.usedOffers === 'boolean' ? ctx.usedOffers : null,
    skipNoBuyBox:
      typeof ctx.skipNoBuyBox === 'boolean' ? ctx.skipNoBuyBox : null,
    gateReason: strOrNull(ctx.gateReason),
    holdReason: deriveRepricerHoldReason(row),
  };
}

/**
 * Smallest price (in pennies) >= start that satisfies `meets`, capped at maxAllowed
 * (or a loose cap of cost*5 when there is no ceiling). Mirrors the engine's
 * "hard safety" binary search so the exported floor equals what the engine would set.
 * Returns start unchanged when start already meets, or when nothing up to the cap meets.
 */
export function smallestPriceMeeting(
  start: number,
  maxAllowed: number | null,
  cost: number,
  meets: (price: number) => boolean,
): number {
  if (meets(start)) return start;
  if (maxAllowed != null && !meets(maxAllowed)) return start;
  let loP = Math.round(start * 100);
  let hiP = Math.round(
    (maxAllowed != null ? maxAllowed : Math.max(start, cost * 5)) * 100,
  );
  if (maxAllowed == null) {
    let expansions = 0;
    while (expansions < 10 && !meets(hiP / 100)) {
      hiP = Math.min(hiP * 2, Math.round(cost * 1000));
      expansions += 1;
    }
  }
  if (!meets(hiP / 100)) return start;
  while (loP + 1 < hiP) {
    const mid = Math.floor((loP + hiP) / 2);
    if (meets(mid / 100)) hiP = mid;
    else loP = mid;
  }
  return hiP / 100;
}

/** Org VAT settings (no identifiers beyond the type/rates). */
export function serializeVatSettingsForExport(org: OrgVatLike) {
  return {
    vatRegistrationType: org?.vatRegistrationType ?? 'NON_VAT_REGISTERED',
    vatEffectiveDate: isoOrNull(org?.vatEffectiveDate),
    vatRatePct: toNumOrNull(org?.vatRatePct),
    vatFlatRatePct: toNumOrNull(org?.vatFlatRatePct),
    vatCostsIncludeVat: org?.vatCostsIncludeVat ?? null,
    /** The repricer floor/ceiling maths does not deduct output VAT today. */
    repricerBoundsIncludeVat: false,
  };
}

/** Non-secret engine switches read from env (booleans / numbers only). */
export function repricerEngineSettingsForExport(
  env: Record<string, string | undefined>,
) {
  const truthy = (v: string | undefined) =>
    ['1', 'true', 'yes', 'on'].includes((v ?? '').toLowerCase());
  const falsy = (v: string | undefined) =>
    ['0', 'false', 'no', 'off'].includes((v ?? '').toLowerCase());
  const posInt = (v: string | undefined, d: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : d;
  };
  return {
    liveAmazonUpdates: !truthy(env.REPRICER_DRY_RUN),
    schedulerEnabled: !falsy(env.ENABLE_REPRICER_SCHEDULER ?? 'true'),
    tickEveryMs: posInt(env.REPRICER_TICK_EVERY_MS, 5 * 60 * 1000),
    smartDelayMinutes: posInt(env.REPRICER_SMART_DELAY_MINUTES, 10),
    autoEnrollInStock: !falsy(env.REPRICER_AUTO_ENROLL_IN_STOCK ?? 'true'),
    autoEnrollRuleNameHint:
      (env.REPRICER_AUTO_ENROLL_RULE_NAME ?? '15% 6 months').trim() || null,
    /** Engine currently executes rule 1 only; rule 2 and chainAfterDays/followUpRuleSetId are stored but not run. */
    rulesExecuted: ['rule1'],
    chainExecuted: false,
  };
}
