/** Parse FBA unfulfillable disposition buckets from inventory details or stored raw JSON. */

export type UnfulfillableBreakdown = {
  customerDamaged: number;
  warehouseDamaged: number;
  carrierDamaged: number;
  distributorDamaged: number;
  defective: number;
  expired: number;
};

function n(v: unknown): number {
  const x = Number(v);
  return Number.isFinite(x) ? Math.max(0, Math.floor(x)) : 0;
}

function fromUnfulfillableObject(uq: Record<string, unknown> | null | undefined): UnfulfillableBreakdown {
  return {
    customerDamaged: n(uq?.customerDamagedQuantity ?? uq?.CustomerDamagedQuantity),
    warehouseDamaged: n(uq?.warehouseDamagedQuantity ?? uq?.WarehouseDamagedQuantity),
    carrierDamaged: n(uq?.carrierDamagedQuantity ?? uq?.CarrierDamagedQuantity),
    distributorDamaged: n(uq?.distributorDamagedQuantity ?? uq?.DistributorDamagedQuantity),
    defective: n(uq?.defectiveQuantity ?? uq?.DefectiveQuantity),
    expired: n(uq?.expiredQuantity ?? uq?.ExpiredQuantity),
  };
}

export function parseUnfulfillableBreakdown(raw: unknown): UnfulfillableBreakdown {
  const empty: UnfulfillableBreakdown = {
    customerDamaged: 0,
    warehouseDamaged: 0,
    carrierDamaged: 0,
    distributorDamaged: 0,
    defective: 0,
    expired: 0,
  };
  if (!raw || typeof raw !== 'object') return empty;
  const o = raw as Record<string, unknown>;
  const details =
    (o.inventoryDetails as Record<string, unknown> | undefined) ??
    (o.InventoryDetails as Record<string, unknown> | undefined) ??
    o;
  const uq =
    (details.unfulfillableQuantity as Record<string, unknown> | undefined) ??
    (details.UnfulfillableQuantity as Record<string, unknown> | undefined) ??
    (o.unfulfillableQuantity as Record<string, unknown> | undefined);
  if (uq && typeof uq === 'object') return fromUnfulfillableObject(uq);
  return {
    customerDamaged: n(o.customerDamagedQty),
    warehouseDamaged: n(o.warehouseDamagedQty),
    carrierDamaged: n(o.carrierDamagedQty),
    distributorDamaged: n(o.distributorDamagedQty),
    defective: n(o.defectiveQty),
    expired: n(o.expiredQty),
  };
}

export function formatUnfulfillableReasons(b: UnfulfillableBreakdown): string | null {
  const parts: string[] = [];
  if (b.customerDamaged) parts.push(`customer damaged ${b.customerDamaged}`);
  if (b.warehouseDamaged) parts.push(`warehouse damaged ${b.warehouseDamaged}`);
  if (b.carrierDamaged) parts.push(`carrier damaged ${b.carrierDamaged}`);
  if (b.distributorDamaged) parts.push(`distributor damaged ${b.distributorDamaged}`);
  if (b.defective) parts.push(`defective ${b.defective}`);
  if (b.expired) parts.push(`expired ${b.expired}`);
  return parts.length ? parts.join(', ') : null;
}

const UNSELLABLE_DISPOSITIONS = [
  'customer damaged',
  'customer_damaged',
  'defective',
  'carrier damaged',
  'carrier_damaged',
  'warehouse damaged',
  'warehouse_damaged',
  'damaged',
];

export function isUnsellableReturnDisposition(raw: string | null | undefined): boolean {
  const s = String(raw ?? '').trim().toLowerCase().replace(/[_-]+/g, ' ');
  if (!s) return false;
  if (s.includes('sellable') && !s.includes('unsellable')) return false;
  return UNSELLABLE_DISPOSITIONS.some((d) => s.includes(d.replace(/_/g, ' ')));
}
