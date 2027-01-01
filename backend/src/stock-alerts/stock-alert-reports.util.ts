/** TSV parsers for FBA customer returns and inventory planning. Buyer comments are dropped. */

export type CustomerReturnRow = {
  returnKey: string;
  sku: string;
  asin: string | null;
  quantity: number;
  disposition: string;
  detailedDisposition: string;
  reason: string;
  status: string;
  returnDate: Date | null;
};

export type PlanningRow = {
  sku: string;
  asin: string | null;
  marketplaceId: string;
  availableQty: number;
  age91To180Qty: number;
  age181To270Qty: number;
  age271To365Qty: number;
  age365PlusQty: number;
  expirationDate: Date | null;
};

function splitTsv(text: string): string[][] {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  return lines.map((line) => line.split('\t').map((c) => c.trim()));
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

function qty(raw: string): number {
  const n = Number(raw.replace(/,/g, ''));
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}

function dateOrNull(raw: string): Date | null {
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function parseCustomerReturnsReport(text: string): CustomerReturnRow[] {
  const rows = splitTsv(text);
  if (rows.length < 2) return [];
  const header = rows[0];
  const iSku = headerIndex(header, ['sku', 'seller-sku']);
  const iAsin = headerIndex(header, ['asin']);
  const iQty = headerIndex(header, ['quantity']);
  const iDisp = headerIndex(header, ['detailed-disposition', 'disposition']);
  const iReason = headerIndex(header, ['reason']);
  const iStatus = headerIndex(header, ['status']);
  const iDate = headerIndex(header, ['return-date']);
  const iOrder = headerIndex(header, ['order-id']);
  const iFnsku = headerIndex(header, ['fnsku']);
  const out: CustomerReturnRow[] = [];
  for (const row of rows.slice(1)) {
    const sku = cell(row, iSku);
    if (!sku) continue;
    const detailed = cell(row, iDisp);
    const returnDate = dateOrNull(cell(row, iDate));
    const orderId = cell(row, iOrder);
    const fnsku = cell(row, iFnsku);
    const returnKey = [orderId || 'no-order', sku, fnsku, returnDate?.toISOString() ?? '', detailed]
      .join('|')
      .slice(0, 240);
    out.push({
      returnKey,
      sku,
      asin: cell(row, iAsin) || null,
      quantity: qty(cell(row, iQty)) || 1,
      disposition: detailed,
      detailedDisposition: detailed,
      reason: cell(row, iReason),
      status: cell(row, iStatus),
      returnDate,
    });
  }
  return out;
}

export function parseInventoryPlanningReport(text: string): PlanningRow[] {
  const rows = splitTsv(text);
  if (rows.length < 2) return [];
  const header = rows[0];
  const iSku = headerIndex(header, ['sku']);
  const iAsin = headerIndex(header, ['asin']);
  const iMp = headerIndex(header, ['marketplace', 'marketplace-id']);
  const iAvail = headerIndex(header, ['available', 'afn-fulfillable-quantity']);
  const i91 = headerIndex(header, ['inv-age-91-to-180-days']);
  const i181 = headerIndex(header, ['inv-age-181-to-270-days']);
  const i271 = headerIndex(header, ['inv-age-271-to-365-days']);
  const i365 = headerIndex(header, ['inv-age-365-plus-days']);
  const iExp = headerIndex(header, ['expiration-date', 'expiry-date']);
  const out: PlanningRow[] = [];
  for (const row of rows.slice(1)) {
    const sku = cell(row, iSku);
    if (!sku) continue;
    out.push({
      sku,
      asin: cell(row, iAsin) || null,
      marketplaceId: cell(row, iMp),
      availableQty: qty(cell(row, iAvail)),
      age91To180Qty: qty(cell(row, i91)),
      age181To270Qty: qty(cell(row, i181)),
      age271To365Qty: qty(cell(row, i271)),
      age365PlusQty: qty(cell(row, i365)),
      expirationDate: dateOrNull(cell(row, iExp)),
    });
  }
  return out;
}

export function approachingAgedQty(row: Pick<PlanningRow, 'age91To180Qty'>): number {
  return row.age91To180Qty;
}

export function agedSurchargeQty(
  row: Pick<PlanningRow, 'age181To270Qty' | 'age271To365Qty' | 'age365PlusQty'>,
): number {
  return row.age181To270Qty + row.age271To365Qty + row.age365PlusQty;
}

export function expiringWithinDays(expiration: Date | null, now: Date, days: number): boolean {
  if (!expiration) return false;
  const ms = expiration.getTime() - now.getTime();
  return ms >= 0 && ms <= days * 24 * 60 * 60 * 1000;
}
