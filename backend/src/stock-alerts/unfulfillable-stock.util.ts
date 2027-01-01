import { parseInventorySummaryDetail } from '../amazon/unfulfillable-detail.util';
import {
  formatUnfulfillableReasons,
  parseUnfulfillableBreakdown,
  type UnfulfillableBreakdown,
} from './unfulfillable-reason.util';

export type StoredUnfulfillableRow = {
  unfulfillableQty?: number | null;
  customerDamagedQty?: number | null;
  warehouseDamagedQty?: number | null;
  distributorDamagedQty?: number | null;
  carrierDamagedQty?: number | null;
  defectiveQty?: number | null;
  expiredQty?: number | null;
  rawJson?: unknown;
  updatedAt?: Date | string | null;
  marketplaceId?: string | null;
  productId?: string | null;
  sku?: string | null;
  researchingQty?: number | null;
  fulfillableQty?: number | null;
  listingStatus?: string | null;
  listingHasOffer?: boolean | null;
};

export type UnfulfillableStockView = {
  unfulfillableQty: number;
  breakdown: UnfulfillableBreakdown;
  reason: string | null;
  expiredQty: number;
};

function n(v: unknown): number {
  const x = Number(v);
  return Number.isFinite(x) ? Math.max(0, Math.floor(x)) : 0;
}

function bucketSum(b: UnfulfillableBreakdown): number {
  return (
    b.customerDamaged +
    b.warehouseDamaged +
    b.distributorDamaged +
    b.carrierDamaged +
    b.defective +
    b.expired
  );
}

function mergeBreakdown(
  stored: UnfulfillableBreakdown,
  parsed: UnfulfillableBreakdown,
): UnfulfillableBreakdown {
  return {
    customerDamaged: stored.customerDamaged || parsed.customerDamaged,
    warehouseDamaged: stored.warehouseDamaged || parsed.warehouseDamaged,
    distributorDamaged: stored.distributorDamaged || parsed.distributorDamaged,
    carrierDamaged: stored.carrierDamaged || parsed.carrierDamaged,
    defective: stored.defective || parsed.defective,
    expired: stored.expired || parsed.expired,
  };
}

/** Same six buckets as getInventorySummaries details=true / the unfulfillable-detail route. */
export function unfulfillableFieldsFromSummary(summary: unknown): {
  unfulfillableQty: number;
  customerDamagedQty: number;
  warehouseDamagedQty: number;
  distributorDamagedQty: number;
  carrierDamagedQty: number;
  defectiveQty: number;
  expiredQty: number;
} {
  const parsed = parseInventorySummaryDetail(summary);
  const uq = parsed.unfulfillableQuantity;
  const breakdown: UnfulfillableBreakdown = {
    customerDamaged: uq.customerDamagedQuantity,
    warehouseDamaged: uq.warehouseDamagedQuantity,
    distributorDamaged: uq.distributorDamagedQuantity,
    carrierDamaged: uq.carrierDamagedQuantity,
    defective: uq.defectiveQuantity,
    expired: uq.expiredQuantity,
  };
  return {
    unfulfillableQty: Math.max(uq.totalUnfulfillableQuantity, bucketSum(breakdown)),
    customerDamagedQty: breakdown.customerDamaged,
    warehouseDamagedQty: breakdown.warehouseDamaged,
    distributorDamagedQty: breakdown.distributorDamaged,
    carrierDamagedQty: breakdown.carrierDamaged,
    defectiveQty: breakdown.defective,
    expiredQty: breakdown.expired,
  };
}

export function unfulfillableStockFromStoredRow(row: StoredUnfulfillableRow): UnfulfillableStockView {
  const fromRaw = parseUnfulfillableBreakdown(row.rawJson);
  const fromDetail = parseInventorySummaryDetail(row.rawJson).unfulfillableQuantity;
  const stored: UnfulfillableBreakdown = {
    customerDamaged: n(row.customerDamagedQty),
    warehouseDamaged: n(row.warehouseDamagedQty),
    distributorDamaged: n(row.distributorDamagedQty),
    carrierDamaged: n(row.carrierDamagedQty),
    defective: n(row.defectiveQty),
    expired: n(row.expiredQty),
  };
  const parsed: UnfulfillableBreakdown = {
    customerDamaged: fromRaw.customerDamaged || fromDetail.customerDamagedQuantity,
    warehouseDamaged: fromRaw.warehouseDamaged || fromDetail.warehouseDamagedQuantity,
    distributorDamaged: fromRaw.distributorDamaged || fromDetail.distributorDamagedQuantity,
    carrierDamaged: fromRaw.carrierDamaged || fromDetail.carrierDamagedQuantity,
    defective: fromRaw.defective || fromDetail.defectiveQuantity,
    expired: fromRaw.expired || fromDetail.expiredQuantity,
  };
  const breakdown = mergeBreakdown(stored, parsed);
  const unfulfillableQty = Math.max(
    n(row.unfulfillableQty),
    bucketSum(breakdown),
    fromDetail.totalUnfulfillableQuantity,
  );
  return {
    unfulfillableQty,
    breakdown,
    reason: formatUnfulfillableReasons(breakdown),
    expiredQty: Math.max(n(row.expiredQty), breakdown.expired),
  };
}

function asTime(v: Date | string | null | undefined): number {
  if (v == null) return 0;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(t) ? t : 0;
}

/** Keep the newest row per SKU + marketplace so duplicate seller logins do not hide stock. */
export function pickLatestUnfulfillableRows<T extends StoredUnfulfillableRow>(rows: T[]): T[] {
  const byKey = new Map<string, T>();
  for (const row of rows) {
    const sku = String(row.sku ?? '').trim();
    const marketplaceId = String(row.marketplaceId ?? '').trim();
    const key = sku ? `${sku}|${marketplaceId}` : String(row.productId ?? `${marketplaceId}`);
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, row);
      continue;
    }
    const prevView = unfulfillableStockFromStoredRow(prev);
    const nextView = unfulfillableStockFromStoredRow(row);
    if (
      nextView.unfulfillableQty > prevView.unfulfillableQty ||
      (nextView.unfulfillableQty === prevView.unfulfillableQty &&
        asTime(row.updatedAt) >= asTime(prev.updatedAt))
    ) {
      byKey.set(key, row);
    }
  }
  return [...byKey.values()];
}
