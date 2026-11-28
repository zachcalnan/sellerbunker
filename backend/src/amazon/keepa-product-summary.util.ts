import {
  KEEPA_CSV,
  currencyForKeepaDomain,
  keepaMinutesToUnixMs,
  keepaRawToMajor,
  marketplaceIdToKeepaDomain,
} from './keepa-deal-check.util';
import type { KeepaProductPayload } from './keepa.client';

export type KeepaPricePoint = {
  current: number | null;
  avg90: number | null;
};

export type KeepaSalesRankPoint = {
  date: string;
  rank: number;
};

export type KeepaProductSummary = {
  asin: string;
  found: boolean;
  title: string | null;
  category: string | null;
  categoryId: number | null;
  salesRank: number | null;
  avgRank30: number | null;
  avgRank90: number | null;
  avgRank180: number | null;
  salesRankDrops30: number | null;
  salesRankDrops90: number | null;
  salesRankDrops180: number | null;
  monthlySold: number | null;
  offerCount: number | null;
  buyBox: KeepaPricePoint;
  amazon: KeepaPricePoint;
  new: KeepaPricePoint;
  salesRankHistory: KeepaSalesRankPoint[];
};

const HISTORY_DAYS = 180;

export function resolveKeepaMarketplace(raw?: string | null): {
  domainId: number;
  marketplace: string;
  currency: string;
} {
  const value = String(raw ?? '').trim();
  if (!value) {
    return { domainId: 2, marketplace: 'UK', currency: 'GBP' };
  }
  const code = value.toUpperCase();
  const byCode: Record<string, { domainId: number; marketplace: string }> = {
    UK: { domainId: 2, marketplace: 'UK' },
    GB: { domainId: 2, marketplace: 'UK' },
    US: { domainId: 1, marketplace: 'US' },
    DE: { domainId: 3, marketplace: 'DE' },
    FR: { domainId: 4, marketplace: 'FR' },
    JP: { domainId: 5, marketplace: 'JP' },
    CA: { domainId: 6, marketplace: 'CA' },
    IT: { domainId: 8, marketplace: 'IT' },
    ES: { domainId: 9, marketplace: 'ES' },
  };
  if (byCode[code]) {
    const hit = byCode[code];
    return { ...hit, currency: currencyForKeepaDomain(hit.domainId) };
  }
  if (/^\d+$/.test(value)) {
    const domainId = Number(value);
    return {
      domainId,
      marketplace: code,
      currency: currencyForKeepaDomain(domainId),
    };
  }
  const domainId = marketplaceIdToKeepaDomain(value);
  return {
    domainId,
    marketplace: value,
    currency: currencyForKeepaDomain(domainId),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function numAt(arr: unknown, index: number): number | null {
  if (!Array.isArray(arr) || index < 0 || index >= arr.length) return null;
  const n = Number(arr[index]);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function rankAt(arr: unknown, index: number): number | null {
  const n = numAt(arr, index);
  if (n == null) return null;
  return Math.round(n);
}

function priceAt(arr: unknown, index: number, domainId: number): number | null {
  const n = numAt(arr, index);
  if (n == null) return null;
  const major = keepaRawToMajor(n, domainId);
  if (!Number.isFinite(major) || major <= 0) return null;
  if (domainId === 5) return Math.round(major);
  return Math.round(major * 100) / 100;
}

function intField(stats: Record<string, unknown> | null, key: string): number | null {
  if (!stats) return null;
  const n = Number(stats[key]);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

function categoryOf(product: KeepaProductPayload): {
  category: string | null;
  categoryId: number | null;
} {
  const ref = Number(product.salesRankReference);
  const categoryId = Number.isFinite(ref) && ref > 0 ? ref : null;
  const tree = Array.isArray(product.categoryTree) ? product.categoryTree : [];
  const match =
    categoryId != null
      ? tree.find((c) => Number(c?.catId) === categoryId)
      : undefined;
  const chosen = match ?? tree[0];
  const name = chosen?.name != null ? String(chosen.name).trim() : '';
  return {
    category: name || null,
    categoryId: categoryId ?? (chosen?.catId != null ? Number(chosen.catId) : null),
  };
}

function offerCountOf(stats: Record<string, unknown> | null): number | null {
  const total = intField(stats, 'totalOfferCount');
  if (total != null) return total;
  const fba = intField(stats, 'offerCountFBA');
  const fbm = intField(stats, 'offerCountFBM');
  if (fba == null && fbm == null) return null;
  return (fba ?? 0) + (fbm ?? 0);
}

/** One rank per UTC day (last known rank that day) over the last 180 days. */
export function compactSalesRankHistory(
  csv: unknown,
  nowMs: number = Date.now(),
): KeepaSalesRankPoint[] {
  if (!Array.isArray(csv)) return [];
  const row = csv[KEEPA_CSV.SALES];
  if (!Array.isArray(row) || row.length < 2) return [];
  const startMs = nowMs - HISTORY_DAYS * 86_400_000;
  const byDay = new Map<string, number>();
  for (let i = 0; i + 1 < row.length; i += 2) {
    const tRaw = Number(row[i]);
    const rankRaw = Number(row[i + 1]);
    if (!Number.isFinite(tRaw) || !Number.isFinite(rankRaw) || rankRaw < 0) continue;
    const tMs = keepaMinutesToUnixMs(tRaw);
    if (tMs < startMs || tMs > nowMs + 86_400_000) continue;
    const date = new Date(tMs).toISOString().slice(0, 10);
    byDay.set(date, Math.round(rankRaw));
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([date, rank]) => ({ date, rank }));
}

export function summarizeKeepaProduct(
  product: KeepaProductPayload,
  domainId: number,
  nowMs?: number,
): KeepaProductSummary {
  const stats = asRecord(product.stats);
  const current = stats?.current;
  const avg30 = stats?.avg30;
  const avg90 = stats?.avg90;
  const avg180 = stats?.avg180;
  const { category, categoryId } = categoryOf(product);
  const monthly = Number(product.monthlySold);
  return {
    asin: String(product.asin ?? '').trim().toUpperCase(),
    found: true,
    title: product.title != null && String(product.title).trim() ? String(product.title) : null,
    category,
    categoryId: categoryId != null && Number.isFinite(categoryId) ? categoryId : null,
    salesRank: rankAt(current, KEEPA_CSV.SALES),
    avgRank30: rankAt(avg30, KEEPA_CSV.SALES),
    avgRank90: rankAt(avg90, KEEPA_CSV.SALES),
    avgRank180: rankAt(avg180, KEEPA_CSV.SALES),
    salesRankDrops30: intField(stats, 'salesRankDrops30'),
    salesRankDrops90: intField(stats, 'salesRankDrops90'),
    salesRankDrops180: intField(stats, 'salesRankDrops180'),
    monthlySold: Number.isFinite(monthly) && monthly >= 0 ? Math.round(monthly) : null,
    offerCount: offerCountOf(stats),
    buyBox: {
      current: priceAt(current, KEEPA_CSV.BUY_BOX_SHIPPING, domainId),
      avg90: priceAt(avg90, KEEPA_CSV.BUY_BOX_SHIPPING, domainId),
    },
    amazon: {
      current: priceAt(current, KEEPA_CSV.AMAZON, domainId),
      avg90: priceAt(avg90, KEEPA_CSV.AMAZON, domainId),
    },
    new: {
      current: priceAt(current, KEEPA_CSV.NEW, domainId),
      avg90: priceAt(avg90, KEEPA_CSV.NEW, domainId),
    },
    salesRankHistory: compactSalesRankHistory(product.csv, nowMs),
  };
}

export function missingKeepaProduct(asin: string): KeepaProductSummary {
  const empty: KeepaPricePoint = { current: null, avg90: null };
  return {
    asin,
    found: false,
    title: null,
    category: null,
    categoryId: null,
    salesRank: null,
    avgRank30: null,
    avgRank90: null,
    avgRank180: null,
    salesRankDrops30: null,
    salesRankDrops90: null,
    salesRankDrops180: null,
    monthlySold: null,
    offerCount: null,
    buyBox: empty,
    amazon: empty,
    new: empty,
    salesRankHistory: [],
  };
}
