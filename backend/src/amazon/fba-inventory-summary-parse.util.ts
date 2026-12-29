/**
 * Helpers for FBA Inventory API v1 inventorySummaries rows.
 * productName is the marketplace-localized listing title (often present even at qty 0).
 */

export function parseFbaInventoryProductName(summary: unknown): string | null {
  if (!summary || typeof summary !== 'object') return null;
  const o = summary as Record<string, unknown>;
  const raw = o.productName ?? o.ProductName;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

/** True when Product.title / imageUrl should be treated as missing for enrichment. */
export function isBlankProductCatalogAttr(
  value: string | null | undefined,
): boolean {
  return value == null || !String(value).trim();
}

function qtyFromDetails(
  details: Record<string, unknown> | null | undefined,
  afnKey: string,
  plainKey: string,
): number {
  if (!details) return 0;
  const raw = details[afnKey] ?? details[plainKey] ?? 0;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

/**
 * Inbound units from an inventorySummaries details object.
 * SP-API returns either afnInbound* or inbound*Quantity depending on the payload.
 */
export function inboundQtyFromInventoryDetails(details: unknown): number {
  const d =
    details && typeof details === 'object'
      ? (details as Record<string, unknown>)
      : null;
  return (
    qtyFromDetails(d, 'afnInboundWorkingQuantity', 'inboundWorkingQuantity') +
    qtyFromDetails(d, 'afnInboundShippedQuantity', 'inboundShippedQuantity') +
    qtyFromDetails(d, 'afnInboundReceivingQuantity', 'inboundReceivingQuantity')
  );
}

export function fulfillableQtyFromInventoryDetails(details: unknown): number {
  const d =
    details && typeof details === 'object'
      ? (details as Record<string, unknown>)
      : null;
  return qtyFromDetails(d, 'afnFulfillableQuantity', 'fulfillableQuantity');
}

/** Prefer granular inbound buckets when the stored inbound total was saved as 0. */
export function resolvedInboundQty(row: {
  inboundQty?: number | null;
  inboundWorkingQty?: number | null;
  inboundShippedQty?: number | null;
  inboundReceivingQty?: number | null;
} | null | undefined): number {
  if (!row) return 0;
  const granular =
    Math.max(0, Number(row.inboundWorkingQty) || 0) +
    Math.max(0, Number(row.inboundShippedQty) || 0) +
    Math.max(0, Number(row.inboundReceivingQty) || 0);
  if (granular > 0) return granular;
  return Math.max(0, Number(row.inboundQty) || 0);
}

/** Add inbound units that were omitted from a stored total saved while inbound parsed as 0. */
export function resolvedCurrentQty(row: {
  currentQty?: number | null;
  inboundQty?: number | null;
  inboundWorkingQty?: number | null;
  inboundShippedQty?: number | null;
  inboundReceivingQty?: number | null;
} | null | undefined): number {
  if (!row) return 0;
  const stored = Math.max(0, Number(row.currentQty) || 0);
  const storedInbound = Math.max(0, Number(row.inboundQty) || 0);
  const inbound = resolvedInboundQty(row);
  if (inbound > storedInbound) return stored + (inbound - storedInbound);
  return stored;
}
