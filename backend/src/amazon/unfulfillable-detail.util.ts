/** Read-only parsers for FBA unfulfillable detail. No buyer fields. */

export const UK_MARKETPLACE_ID = 'A1F83G8C2ARO7P';

export type UnfulfillableQuantityBreakdown = {
  customerDamagedQuantity: number;
  warehouseDamagedQuantity: number;
  distributorDamagedQuantity: number;
  carrierDamagedQuantity: number;
  defectiveQuantity: number;
  expiredQuantity: number;
  totalUnfulfillableQuantity: number;
};

export type ReservedQuantityBreakdown = {
  pendingCustomerOrderQuantity: number;
  pendingTransshipmentQuantity: number;
  fcProcessingQuantity: number;
  totalReservedQuantity: number;
};

export type ResearchingQuantityBreakdown = {
  totalResearchingQuantity: number;
  researchingQuantityBreakdown: Array<{ name: string; quantity: number }>;
};

export type LedgerDetailEvent = {
  date: string | null;
  eventType: string;
  referenceId: string;
  quantity: number;
  disposition: string;
  reason: string;
  fulfillmentCenter: string;
  sku: string;
  asin: string | null;
};

function n(v: unknown): number {
  const x = Number(v);
  return Number.isFinite(x) ? Math.trunc(x) : 0;
}

function qtyNonNeg(v: unknown): number {
  return Math.max(0, n(v));
}

export function parseInventorySummaryDetail(summary: unknown): {
  sku: string | null;
  asin: string | null;
  unfulfillableQuantity: UnfulfillableQuantityBreakdown;
  reservedQuantity: ReservedQuantityBreakdown;
  researchingQuantity: ResearchingQuantityBreakdown;
} {
  const s = (summary ?? {}) as Record<string, unknown>;
  const details =
    (s.inventoryDetails as Record<string, unknown> | undefined) ??
    (s.InventoryDetails as Record<string, unknown> | undefined) ??
    {};
  const uq =
    (details.unfulfillableQuantity as Record<string, unknown> | undefined) ??
    (details.UnfulfillableQuantity as Record<string, unknown> | undefined) ??
    {};
  const rq =
    (details.reservedQuantity as Record<string, unknown> | undefined) ??
    (details.ReservedQuantity as Record<string, unknown> | undefined) ??
    {};
  const researching =
    (details.researchingQuantity as Record<string, unknown> | undefined) ??
    (details.ResearchingQuantity as Record<string, unknown> | undefined) ??
    {};
  const breakdownRaw =
    researching.researchingQuantityBreakdown ??
    researching.ResearchingQuantityBreakdown ??
    [];
  const researchingQuantityBreakdown = Array.isArray(breakdownRaw)
    ? breakdownRaw
        .map((row) => {
          const o = (row ?? {}) as Record<string, unknown>;
          return {
            name: String(o.name ?? o.Name ?? ''),
            quantity: qtyNonNeg(o.quantity ?? o.Quantity),
          };
        })
        .filter((row) => row.name)
    : [];

  return {
    sku: (s.sellerSku ?? s.SellerSku ?? s.sellerSKU ?? null) as string | null,
    asin: (s.asin ?? s.ASIN ?? null) as string | null,
    unfulfillableQuantity: {
      customerDamagedQuantity: qtyNonNeg(uq.customerDamagedQuantity ?? uq.CustomerDamagedQuantity),
      warehouseDamagedQuantity: qtyNonNeg(uq.warehouseDamagedQuantity ?? uq.WarehouseDamagedQuantity),
      distributorDamagedQuantity: qtyNonNeg(
        uq.distributorDamagedQuantity ?? uq.DistributorDamagedQuantity,
      ),
      carrierDamagedQuantity: qtyNonNeg(uq.carrierDamagedQuantity ?? uq.CarrierDamagedQuantity),
      defectiveQuantity: qtyNonNeg(uq.defectiveQuantity ?? uq.DefectiveQuantity),
      expiredQuantity: qtyNonNeg(uq.expiredQuantity ?? uq.ExpiredQuantity),
      totalUnfulfillableQuantity: qtyNonNeg(
        uq.totalUnfulfillableQuantity ?? uq.TotalUnfulfillableQuantity,
      ),
    },
    reservedQuantity: {
      pendingCustomerOrderQuantity: qtyNonNeg(
        rq.pendingCustomerOrderQuantity ?? rq.PendingCustomerOrderQuantity,
      ),
      pendingTransshipmentQuantity: qtyNonNeg(
        rq.pendingTransshipmentQuantity ?? rq.PendingTransshipmentQuantity,
      ),
      fcProcessingQuantity: qtyNonNeg(rq.fcProcessingQuantity ?? rq.FcProcessingQuantity),
      totalReservedQuantity: qtyNonNeg(rq.totalReservedQuantity ?? rq.TotalReservedQuantity),
    },
    researchingQuantity: {
      totalResearchingQuantity: qtyNonNeg(
        researching.totalResearchingQuantity ?? researching.TotalResearchingQuantity,
      ),
      researchingQuantityBreakdown,
    },
  };
}

function splitTsv(text: string): string[][] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => line.split('\t').map((c) => c.trim()));
}

function headerIndex(header: string[], names: string[]): number {
  const lower = header.map((h) => h.toLowerCase());
  for (const name of names) {
    const i = lower.indexOf(name.toLowerCase());
    if (i >= 0) return i;
  }
  return -1;
}

function cell(row: string[], i: number): string {
  return i >= 0 && i < row.length ? row[i] : '';
}

export function parseLedgerDetailReport(text: string): LedgerDetailEvent[] {
  const rows = splitTsv(text);
  if (rows.length < 2) return [];
  const header = rows[0];
  const iDate = headerIndex(header, ['date', 'date and time', 'datetime']);
  const iSku = headerIndex(header, ['msku', 'sku', 'seller-sku']);
  const iAsin = headerIndex(header, ['asin']);
  const iEvent = headerIndex(header, ['event type', 'event-type']);
  const iRef = headerIndex(header, ['reference id', 'reference-id', 'referenceid']);
  const iQty = headerIndex(header, ['quantity']);
  const iFc = headerIndex(header, ['fulfillment center', 'fulfillment-center', 'fc']);
  const iDisp = headerIndex(header, ['disposition']);
  const iReason = headerIndex(header, ['reason']);
  const out: LedgerDetailEvent[] = [];
  for (const row of rows.slice(1)) {
    const sku = cell(row, iSku);
    if (!sku) continue;
    out.push({
      date: cell(row, iDate) || null,
      eventType: cell(row, iEvent),
      referenceId: cell(row, iRef),
      quantity: n(cell(row, iQty)),
      disposition: cell(row, iDisp),
      reason: cell(row, iReason),
      fulfillmentCenter: cell(row, iFc),
      sku,
      asin: cell(row, iAsin) || null,
    });
  }
  return out;
}

export function filterLedgerEventsForSku(
  events: LedgerDetailEvent[],
  sku: string,
  asin?: string | null,
): LedgerDetailEvent[] {
  const skuNorm = sku.trim().toUpperCase();
  const asinNorm = (asin ?? '').trim().toUpperCase();
  return events.filter((event) => {
    if (event.sku.trim().toUpperCase() === skuNorm) return true;
    return Boolean(asinNorm) && (event.asin ?? '').trim().toUpperCase() === asinNorm;
  });
}

export function formatUnfulfillableReasonCounts(b: {
  customerDamagedQty?: number;
  warehouseDamagedQty?: number;
  distributorDamagedQty?: number;
  carrierDamagedQty?: number;
  defectiveQty?: number;
  expiredQty?: number;
}): string | null {
  const parts: string[] = [];
  if (b.customerDamagedQty) parts.push(`customer damaged ${b.customerDamagedQty}`);
  if (b.warehouseDamagedQty) parts.push(`warehouse damaged ${b.warehouseDamagedQty}`);
  if (b.carrierDamagedQty) parts.push(`carrier damaged ${b.carrierDamagedQty}`);
  if (b.distributorDamagedQty) parts.push(`distributor damaged ${b.distributorDamagedQty}`);
  if (b.defectiveQty) parts.push(`defective ${b.defectiveQty}`);
  if (b.expiredQty) parts.push(`expired ${b.expiredQty}`);
  return parts.length ? parts.join(', ') : null;
}
