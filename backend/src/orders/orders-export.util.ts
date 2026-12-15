/**
 * Pure helpers for the read-only orders export (GET /api/orders/export-api-key).
 * No I/O here. Raw Amazon payloads (Order.rawResponse / OrderItem.rawResponse) are only
 * read through an explicit whitelist of non-PII keys; buyer name, email, address and phone
 * are never copied out.
 */

export const ORDERS_EXPORT_DEFAULT_TAKE = 100;
export const ORDERS_EXPORT_MAX_TAKE = 500;
export const ORDERS_EXPORT_DEFAULT_DAYS = 30;
export const ORDERS_EXPORT_MAX_WINDOW_DAYS = 400;
export const ORDERS_EXPORT_SUMMARY_MAX_ROWS = 20000;

const DAY_MS = 86_400_000;

export function parseOrdersExportTake(raw: unknown): number {
  if (raw == null || raw === '') return ORDERS_EXPORT_DEFAULT_TAKE;
  const n = Number(raw);
  if (!Number.isFinite(n)) return ORDERS_EXPORT_DEFAULT_TAKE;
  return Math.max(1, Math.min(ORDERS_EXPORT_MAX_TAKE, Math.floor(n)));
}

/** Cursor is the `order_items.id` (uuid) of the last row on the previous page. */
export function parseOrdersExportCursor(raw: unknown): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  return /^[0-9a-fA-F-]{8,64}$/.test(s) ? s : null;
}

export class OrdersExportQueryError extends Error {}

/** ISO date/time → Date. Accepts `YYYY-MM-DD` (UTC midnight) or full ISO. */
export function parseIsoDate(raw: unknown, name: string): Date | null {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string')
    throw new OrdersExportQueryError(`${name} must be an ISO date`);
  const s = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(s)) {
    throw new OrdersExportQueryError(
      `${name} must be an ISO date (e.g. 2026-12-01 or 2026-12-01T00:00:00Z)`,
    );
  }
  const d = new Date(s.length === 10 ? `${s}T00:00:00Z` : s);
  if (Number.isNaN(d.getTime()))
    throw new OrdersExportQueryError(`${name} is not a valid date`);
  return d;
}

export function resolveWindow(
  sinceRaw: unknown,
  untilRaw: unknown,
  now: Date = new Date(),
): { since: Date; until: Date } {
  const until = parseIsoDate(untilRaw, 'until') ?? now;
  const since =
    parseIsoDate(sinceRaw, 'since') ??
    new Date(until.getTime() - ORDERS_EXPORT_DEFAULT_DAYS * DAY_MS);
  if (since.getTime() > until.getTime()) {
    throw new OrdersExportQueryError('since must be before until');
  }
  if (
    until.getTime() - since.getTime() >
    ORDERS_EXPORT_MAX_WINDOW_DAYS * DAY_MS
  ) {
    throw new OrdersExportQueryError(
      `window must be at most ${ORDERS_EXPORT_MAX_WINDOW_DAYS} days`,
    );
  }
  return { since, until };
}

export function parseFilter(raw: unknown, name: string): string | null {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string')
    throw new OrdersExportQueryError(`${name} must be a string`);
  const s = raw.trim();
  if (!s) return null;
  if (s.length > 80 || !/^[A-Za-z0-9 ._:+\-/]+$/.test(s)) {
    throw new OrdersExportQueryError(`${name} contains unsupported characters`);
  }
  return s;
}

export function toNum(v: unknown): number | null {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return Number(v);
  const text =
    typeof v === 'string' ? v : (v as { toString(): string }).toString();
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

export function round2(n: number | null | undefined): number | null {
  if (n == null || !Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

export function isoOrNull(v: unknown): string | null {
  if (v == null) return null;
  if (!(v instanceof Date) && typeof v !== 'string' && typeof v !== 'number')
    return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function obj(v: unknown): Record<string, unknown> | null {
  return v != null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function money(v: unknown): number | null {
  if (v == null) return null;
  if (typeof v === 'number' || typeof v === 'string') return toNum(v);
  const o = obj(v);
  if (!o) return null;
  return toNum(o.Amount ?? o.amount ?? o.CurrencyAmount ?? o.currencyAmount);
}

function pick(o: Record<string, unknown> | null, ...keys: string[]): unknown {
  if (!o) return undefined;
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k];
  return undefined;
}

/** Order-level, non-PII fields from the stored SP-API getOrders payload. */
export function orderFieldsFromRaw(raw: unknown) {
  const o = obj(raw);
  return {
    lastUpdate: str(pick(o, 'LastUpdateDate', 'lastUpdateDate')),
    orderStatus: str(pick(o, 'OrderStatus', 'orderStatus')),
    fulfillmentChannel: str(
      pick(o, 'FulfillmentChannel', 'fulfillmentChannel'),
    ),
    salesChannel: str(pick(o, 'SalesChannel', 'salesChannel')),
    marketplaceId: str(pick(o, 'MarketplaceId', 'marketplaceId')),
    purchaseDate: str(pick(o, 'PurchaseDate', 'purchaseDate')),
    isBusinessOrder:
      typeof pick(o, 'IsBusinessOrder', 'isBusinessOrder') === 'boolean'
        ? (pick(o, 'IsBusinessOrder', 'isBusinessOrder') as boolean)
        : null,
  };
}

/** Line-level fields from the stored SP-API getOrderItems payload (no buyer data there). */
export function itemFieldsFromRaw(raw: unknown) {
  const o = obj(raw);
  const promo = money(pick(o, 'PromotionDiscount', 'promotionDiscount'));
  const promoTax = money(
    pick(o, 'PromotionDiscountTax', 'promotionDiscountTax'),
  );
  const shipDisc = money(pick(o, 'ShippingDiscount', 'shippingDiscount'));
  return {
    title: str(pick(o, 'Title', 'title')),
    itemPrice: money(pick(o, 'ItemPrice', 'itemPrice')),
    itemTax: money(pick(o, 'ItemTax', 'itemTax')),
    promotionDiscount:
      promo == null && promoTax == null ? null : Math.abs(promo ?? 0),
    shippingPrice: money(pick(o, 'ShippingPrice', 'shippingPrice')),
    shippingDiscount: shipDisc == null ? null : Math.abs(shipDisc),
    quantityShipped: toNum(pick(o, 'QuantityShipped', 'quantityShipped')),
    fulfillmentChannel: str(
      pick(o, 'FulfillmentChannel', 'fulfillmentChannel'),
    ),
  };
}

export type OrderFlag = 'cancelled' | 'returned' | 'unfulfillable' | null;

/** Same classification the dashboard uses to exclude non-sales (cancelled / returned / unfulfillable). */
export function orderFlag(status: string | null | undefined): OrderFlag {
  const n = String(status ?? '')
    .trim()
    .toLowerCase();
  if (!n) return null;
  if (n === 'unfulfillable') return 'unfulfillable';
  if (n === 'canceled' || n === 'cancelled') return 'cancelled';
  if (n === 'pendingreturn' || n.includes('refund') || n.includes('return'))
    return 'returned';
  return null;
}

export type OrderItemRowLike = {
  id: string;
  orderDbId: string;
  orderId: string;
  orderItemId: string;
  marketplace: string;
  sku: string;
  asin: string | null;
  quantity: number;
  revenueTotal: unknown;
  shippingChargedTotal: unknown;
  taxChargedTotal: unknown;
  amazonFeesTotal: unknown;
  feesSource: string | null;
  settledReferralFeeTotal: unknown;
  settledFbaFeeTotal: unknown;
  settledDigitalServiceFeeTotal: unknown;
  cogsTotal: unknown;
  profit: unknown;
  rawResponse: unknown;
  orderDate: Date | string;
  updatedAt: Date | string;
  product?: { title?: string | null } | null;
  order?: {
    amazonOrderStatus?: string | null;
    rawResponse?: unknown;
    updatedAt?: Date | string | null;
  } | null;
};

export function mapOrderItem(row: OrderItemRowLike) {
  const ord = orderFieldsFromRaw(row.order?.rawResponse);
  const it = itemFieldsFromRaw(row.rawResponse);
  const status = str(row.order?.amazonOrderStatus) ?? ord.orderStatus;
  const flag = orderFlag(status);
  const qty = Number(row.quantity) || 0;
  const revenue = toNum(row.revenueTotal);
  const fees = toNum(row.amazonFeesTotal); // stored signed (negative = charged)
  const cogs = toNum(row.cogsTotal);
  let profit = toNum(row.profit);
  let profitSource: 'stored' | 'computed' | null =
    profit != null ? 'stored' : null;
  if (profit == null && revenue != null && fees != null && cogs != null) {
    profit = revenue + (fees <= 0 ? fees : -fees) - cogs;
    profitSource = 'computed';
  }
  const roiPct =
    profit != null && cogs != null && cogs > 0 ? (profit / cogs) * 100 : null;
  const netProceeds =
    revenue != null && fees != null
      ? revenue + (fees <= 0 ? fees : -fees)
      : null;
  const channel =
    (ord.fulfillmentChannel ?? it.fulfillmentChannel)?.toUpperCase() ?? null;
  return {
    id: row.id,
    amazonOrderId: row.orderId,
    orderItemId: row.orderItemId,
    purchaseDate: ord.purchaseDate
      ? (isoOrNull(ord.purchaseDate) ?? isoOrNull(row.orderDate))
      : isoOrNull(row.orderDate),
    lastUpdate: ord.lastUpdate
      ? isoOrNull(ord.lastUpdate)
      : isoOrNull(row.order?.updatedAt ?? row.updatedAt),
    lastUpdateSource: ord.lastUpdate ? 'amazon' : 'db_updated_at',
    orderStatus: status,
    fulfilmentChannel: channel,
    fulfilment: channel === 'AFN' ? 'FBA' : channel === 'MFN' ? 'FBM' : null,
    salesChannel: ord.salesChannel,
    marketplace: row.marketplace,
    marketplaceId: ord.marketplaceId,
    sku: row.sku,
    asin: row.asin,
    title: it.title ?? row.product?.title ?? null,
    quantity: qty,
    quantityShipped: it.quantityShipped,
    itemPrice: round2(it.itemPrice ?? revenue),
    unitPrice: round2(
      (it.itemPrice ?? revenue) != null && qty > 0
        ? (it.itemPrice ?? revenue)! / qty
        : null,
    ),
    revenue: round2(revenue),
    itemTax: round2(it.itemTax ?? toNum(row.taxChargedTotal)),
    promotionDiscount: round2(it.promotionDiscount),
    shippingPrice: round2(it.shippingPrice ?? toNum(row.shippingChargedTotal)),
    amazonFees: round2(fees),
    feesSource: row.feesSource ?? null,
    settledFees: {
      referral: round2(toNum(row.settledReferralFeeTotal)),
      fba: round2(toNum(row.settledFbaFeeTotal)),
      digitalService: round2(toNum(row.settledDigitalServiceFeeTotal)),
    },
    netProceeds: round2(netProceeds),
    cogs: round2(cogs),
    profit: round2(profit),
    profitSource,
    roiPct: round2(roiPct),
    cancelled: flag === 'cancelled',
    returnedOrRefunded: flag === 'returned',
    unfulfillable: flag === 'unfulfillable',
    countsAsSale: flag == null,
  };
}

export type MappedOrderItem = ReturnType<typeof mapOrderItem>;

/** Units / revenue / profit per SKU over the window. Cancelled/returned/unfulfillable lines are excluded from sale totals and counted separately. */
export function summariseBySku(items: MappedOrderItem[]) {
  const m = new Map<
    string,
    {
      sku: string;
      asin: string | null;
      title: string | null;
      units: number;
      orders: Set<string>;
      revenue: number;
      fees: number;
      cogs: number;
      profit: number;
      profitLines: number;
      excludedUnits: number;
      unitPrices: number[];
      firstSaleAt: string | null;
      lastSaleAt: string | null;
    }
  >();
  for (const it of items) {
    const key = it.sku;
    let s = m.get(key);
    if (!s) {
      s = {
        sku: it.sku,
        asin: it.asin,
        title: it.title,
        units: 0,
        orders: new Set(),
        revenue: 0,
        fees: 0,
        cogs: 0,
        profit: 0,
        profitLines: 0,
        excludedUnits: 0,
        unitPrices: [],
        firstSaleAt: null,
        lastSaleAt: null,
      };
      m.set(key, s);
    }
    if (!it.countsAsSale) {
      s.excludedUnits += it.quantity;
      continue;
    }
    s.units += it.quantity;
    s.orders.add(it.amazonOrderId);
    s.revenue += it.revenue ?? 0;
    s.fees += it.amazonFees ?? 0;
    if (it.cogs != null) s.cogs += it.cogs;
    if (it.profit != null) {
      s.profit += it.profit;
      s.profitLines += 1;
    }
    if (it.unitPrice != null && it.quantity > 0)
      s.unitPrices.push(it.unitPrice);
    if (it.purchaseDate) {
      if (!s.firstSaleAt || it.purchaseDate < s.firstSaleAt)
        s.firstSaleAt = it.purchaseDate;
      if (!s.lastSaleAt || it.purchaseDate > s.lastSaleAt)
        s.lastSaleAt = it.purchaseDate;
    }
  }
  return [...m.values()]
    .map((s) => ({
      sku: s.sku,
      asin: s.asin,
      title: s.title,
      units: s.units,
      orders: s.orders.size,
      revenue: round2(s.revenue),
      amazonFees: round2(s.fees),
      cogs: round2(s.cogs),
      profit: s.profitLines ? round2(s.profit) : null,
      roiPct:
        s.profitLines && s.cogs > 0 ? round2((s.profit / s.cogs) * 100) : null,
      avgUnitPrice: s.units > 0 ? round2(s.revenue / s.units) : null,
      minUnitPrice: s.unitPrices.length
        ? round2(Math.min(...s.unitPrices))
        : null,
      maxUnitPrice: s.unitPrices.length
        ? round2(Math.max(...s.unitPrices))
        : null,
      excludedUnits: s.excludedUnits,
      firstSaleAt: s.firstSaleAt,
      lastSaleAt: s.lastSaleAt,
    }))
    .sort((a, b) => b.units - a.units || (b.revenue ?? 0) - (a.revenue ?? 0));
}
