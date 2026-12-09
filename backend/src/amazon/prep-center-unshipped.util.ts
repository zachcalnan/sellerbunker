import {
  findAsinColumnIndex,
  findHeaderColumnIndex,
  normalizeHeader,
} from './purchase-sheet-cogs.util';
import { findPrepInboundHeaderRowIndex } from './prep-center-inbound-sheet.util';

export type PrepInboundSheetRow = {
  sheetRow: number;
  inboundDate: string | null;
  inboundDateIso: string | null;
  orderReference: string | null;
  supplier: string | null;
  productName: string | null;
  asin: string | null;
  sku: string | null;
  qtyExpected: number;
  notes: string | null;
  checkInTracking: string | null;
  qtyReceived: number | null;
  dateReceived: string | null;
  dateReceivedIso: string | null;
  location: string | null;
  checkInStatus: string | null;
  discrepancies: string | null;
  damages: string | null;
  checkedIn: boolean;
};

export type PrepShipmentAllocLine = {
  shipmentId: string;
  status: string | null;
  /** Shipment created instant. */
  createdAt: Date | null;
  unitsReceived: number;
  asin: string | null;
  sku: string | null;
  quantityShipped: number;
  quantityReceived: number;
};

export type PrepUnshippedLot = {
  asin: string | null;
  sku: string | null;
  productName: string | null;
  orderReference: string | null;
  supplier: string | null;
  inboundDate: string | null;
  dateReceived: string | null;
  daysAtPrep: number | null;
  qtyExpected: number;
  qtyReceived: number;
  qtyOnShipments: number;
  /** Units Blue30 has written onto a prep shipment (billing sheet), before Amazon shows the FBA shipment. */
  qtyAddedToShipment: number;
  qtyUnshipped: number;
  checkInStatus: string | null;
  location: string | null;
  checkInTracking: string | null;
  notes: string | null;
  matchedShipmentIds: string[];
};

export type PrepLotStage = 'not_arrived' | 'at_prep' | 'added_to_shipment' | 'closed';

export type PrepLot = PrepUnshippedLot & {
  stage: PrepLotStage;
  discrepancies: string | null;
  damages: string | null;
};

export type PrepNotCheckedInLot = {
  asin: string | null;
  sku: string | null;
  productName: string | null;
  orderReference: string | null;
  supplier: string | null;
  inboundDate: string | null;
  qtyExpected: number;
  discrepancies: string | null;
  damages: string | null;
  notes: string | null;
};

export type PrepUnresolvedLot = {
  sheetRow: number;
  orderReference: string | null;
  productName: string | null;
  supplier: string | null;
  inboundDate: string | null;
  qtyExpected: number;
  reason: string;
};

const LONDON = 'Europe/London';

export function londonYmd(d: Date): string | null {
  if (Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: LONDON,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  if (!y || !m || !day) return null;
  return `${y}-${m}-${day}`;
}

/** Today in Europe/London as UTC midnight of that calendar day. */
export function londonToday(now = new Date()): Date {
  const ymd = londonYmd(now) ?? '1970-01-01';
  const [y, m, d] = ymd.split('-').map((n) => Number(n));
  return new Date(Date.UTC(y, m - 1, d));
}

export function parsePrepSheetDate(raw: unknown): { label: string; iso: string } | null {
  const s = String(raw ?? '').trim();
  if (!s || s === '-' || s === '—') return null;
  const uk = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2}|\d{4})$/.exec(s);
  if (uk) {
    const day = Number(uk[1]);
    const month = Number(uk[2]);
    let year = Number(uk[3]);
    if (year < 100) year += 2000;
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    return { label: `${day}/${month}/${year}`, iso };
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) {
    return {
      label: `${Number(iso[3])}/${Number(iso[2])}/${iso[1]}`,
      iso: `${iso[1]}-${iso[2]}-${iso[3]}`,
    };
  }
  return null;
}

export function daysBetweenIso(fromIso: string, today: Date): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fromIso);
  if (!m) return null;
  const from = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const to = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return Math.round((to - from) / 86400000);
}

function cell(row: string[], idx: number): string {
  if (idx < 0) return '';
  return String(row[idx] ?? '').trim();
}

function parseQty(raw: string): number | null {
  if (!raw || raw === '-' || raw === '—') return null;
  const n = Number(String(raw).replace(/,/g, ''));
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

function normSku(raw: string | null | undefined): string | null {
  const s = String(raw ?? '').trim().toUpperCase();
  return s || null;
}

function normAsin(raw: string | null | undefined): string | null {
  const s = String(raw ?? '')
    .trim()
    .replace(/\s/g, '')
    .toUpperCase();
  if (!s || s === 'ASIN') return null;
  return s;
}

/** Blue30 labels the bay column "No". Fuzzy header match would hit Notes. */
function findPrepLocationColumn(header: string[]): number {
  const norms = header.map(normalizeHeader);
  const exact = norms.findIndex((n) => n === 'no' || n === 'location' || n === 'loc' || n === 'bay');
  return exact;
}

export function parsePrepInboundSheetRows(values: string[][]): PrepInboundSheetRow[] {
  const headerRowIndex = findPrepInboundHeaderRowIndex(values);
  if (headerRowIndex < 0) return [];
  const header = (values[headerRowIndex] ?? []).map((h) => String(h ?? ''));
  const idx = {
    date: findHeaderColumnIndex(header, ['Date']),
    order: findHeaderColumnIndex(header, [
      'Order Reference',
      'Order Ref',
      'Order Num',
      'Order Number',
      'Order #',
    ]),
    supplier: findHeaderColumnIndex(header, ['Supplier', 'Suppliers']),
    name: findHeaderColumnIndex(header, [
      'Amazon Product Name',
      'Product Name',
      'Product',
      'Title',
    ]),
    asin: findAsinColumnIndex(header),
    sku: findHeaderColumnIndex(header, ['SKU', 'Seller SKU']),
    qty: findHeaderColumnIndex(header, ['Quantity', 'Qty', 'Units']),
    notes: findHeaderColumnIndex(header, ['Notes', 'Note']),
    checkTrack: findHeaderColumnIndex(header, [
      'Check-in Tracking Numbers',
      'Check in Tracking Numbers',
      'Check-in Tracking',
      'Checkin Tracking',
    ]),
    qtyRecv: findHeaderColumnIndex(header, [
      'Quantity Received',
      'Qty Received',
      'Received Qty',
    ]),
    dateRecv: findHeaderColumnIndex(header, ['Date Received', 'Received Date']),
    location: findPrepLocationColumn(header),
    checkIn: findHeaderColumnIndex(header, [
      'Check in (ST / OS / HAZ)',
      'Check in',
      'Check-in',
      'Checkin',
    ]),
    totalRecv: findHeaderColumnIndex(header, ['Total Received', 'Total Recieved']),
    discrepancies: findHeaderColumnIndex(header, ['Discrepancies', 'Discrepancy']),
    damages: findHeaderColumnIndex(header, ['Damages', 'Damage']),
  };

  const out: PrepInboundSheetRow[] = [];
  for (let r = headerRowIndex + 1; r < values.length; r++) {
    const row = (values[r] ?? []).map((c) => String(c ?? ''));
    const asin = normAsin(cell(row, idx.asin));
    const orderReference = cell(row, idx.order) || null;
    const productName = cell(row, idx.name) || null;
    const sku = normSku(cell(row, idx.sku));
    if (!asin && !orderReference && !productName && !sku) continue;
    if (asin && asin === 'ASIN') continue;

    const dateReceived = parsePrepSheetDate(cell(row, idx.dateRecv));
    const qtyReceived = parseQty(cell(row, idx.qtyRecv));
    const totalReceived = parseQty(cell(row, idx.totalRecv));
    const checkInStatus = cell(row, idx.checkIn) || null;
    const checkedIn = Boolean(
      dateReceived ||
        qtyReceived != null ||
        totalReceived != null ||
        checkInStatus,
    );
    const qtyExpected = parseQty(cell(row, idx.qty)) ?? 0;
    const receivedUnits =
      qtyReceived != null
        ? qtyReceived
        : totalReceived != null
          ? totalReceived
          : checkedIn
            ? qtyExpected
            : null;
    const inbound = parsePrepSheetDate(cell(row, idx.date));

    out.push({
      sheetRow: r + 1,
      inboundDate: inbound?.label ?? (cell(row, idx.date) || null),
      inboundDateIso: inbound?.iso ?? null,
      orderReference,
      supplier: cell(row, idx.supplier) || null,
      productName,
      asin,
      sku,
      qtyExpected,
      notes: cell(row, idx.notes) || null,
      checkInTracking: cell(row, idx.checkTrack) || null,
      qtyReceived: receivedUnits,
      dateReceived: dateReceived?.label ?? null,
      dateReceivedIso: dateReceived?.iso ?? null,
      location: cell(row, idx.location) || null,
      checkInStatus,
      discrepancies: cell(row, idx.discrepancies) || null,
      damages: cell(row, idx.damages) || null,
      checkedIn,
    });
  }
  return out;
}

function skuCompatible(lotSku: string | null, lineSku: string | null): boolean {
  if (lotSku && lineSku) return lotSku === lineSku;
  return true;
}

function sameProduct(a: PrepShipmentAllocLine, b: PrepShipmentAllocLine): boolean {
  const aa = normAsin(a.asin);
  const ba = normAsin(b.asin);
  if (aa && ba && aa === ba) return skuCompatible(normSku(a.sku), normSku(b.sku));
  const as = normSku(a.sku);
  const bs = normSku(b.sku);
  return Boolean(as && bs && as === bs);
}

/**
 * Drop CANCELLED/DELETED, and same-day CLOSED shipments with 0 received
 * when another shipment that day actually carries the same product.
 */
export function shipmentsEligibleForPrepAllocation(
  lines: PrepShipmentAllocLine[],
): PrepShipmentAllocLine[] {
  const alive = lines.filter((l) => {
    const st = String(l.status ?? '').trim().toUpperCase();
    return st !== 'CANCELLED' && st !== 'CANCELED' && st !== 'DELETED';
  });

  const drop = new Set<PrepShipmentAllocLine>();
  for (const line of alive) {
    const st = String(line.status ?? '').trim().toUpperCase();
    const received = Math.max(0, line.quantityReceived || 0, line.unitsReceived || 0);
    if (st !== 'CLOSED' || received > 0) continue;
    const day = line.createdAt ? londonYmd(line.createdAt) : null;
    if (!day) continue;
    const twin = alive.some((other) => {
      if (other === line || other.shipmentId === line.shipmentId) return false;
      if (!sameProduct(line, other)) return false;
      const otherDay = other.createdAt ? londonYmd(other.createdAt) : null;
      if (otherDay !== day) return false;
      const otherReceived = Math.max(0, other.quantityReceived || 0, other.unitsReceived || 0);
      const otherClosedZero =
        String(other.status ?? '').trim().toUpperCase() === 'CLOSED' && otherReceived === 0;
      return !otherClosedZero && (other.quantityShipped > 0 || otherReceived > 0);
    });
    if (twin) drop.add(line);
  }
  return alive.filter((l) => !drop.has(l));
}

export function allocatePrepUnshipped(opts: {
  rows: PrepInboundSheetRow[];
  shipments: PrepShipmentAllocLine[];
  /** Rows from the prep billing month tabs: stock Blue30 has added to a shipment id. */
  addedToShipment?: PrepShipmentAllocLine[];
  today?: Date;
  minDaysAtPrep?: number;
  includeNotCheckedIn?: boolean;
}): {
  checkedInLots: number;
  checkedInUnits: number;
  unshipped: PrepUnshippedLot[];
  lots: PrepLot[];
  notCheckedIn: PrepNotCheckedInLot[];
  unresolved: PrepUnresolvedLot[];
} {
  const today = opts.today ?? londonToday();
  const minDays = Math.max(0, opts.minDaysAtPrep ?? 0);
  const unresolved: PrepUnresolvedLot[] = [];
  const notCheckedIn: PrepNotCheckedInLot[] = [];
  const checkedIn: PrepInboundSheetRow[] = [];

  for (const row of opts.rows) {
    if (!row.asin && !row.sku) {
      unresolved.push({
        sheetRow: row.sheetRow,
        orderReference: row.orderReference,
        productName: row.productName,
        supplier: row.supplier,
        inboundDate: row.inboundDate,
        qtyExpected: row.qtyExpected,
        reason: 'No ASIN or SKU',
      });
      continue;
    }
    if (!row.checkedIn) {
      if (opts.includeNotCheckedIn) {
        notCheckedIn.push({
          asin: row.asin,
          sku: row.sku,
          productName: row.productName,
          orderReference: row.orderReference,
          supplier: row.supplier,
          inboundDate: row.inboundDate,
          qtyExpected: row.qtyExpected,
          discrepancies: row.discrepancies,
          damages: row.damages,
          notes: row.notes,
        });
      }
      continue;
    }
    checkedIn.push(row);
  }

  const eligible = shipmentsEligibleForPrepAllocation(opts.shipments).map((l) => ({
    ...l,
    asin: normAsin(l.asin),
    sku: normSku(l.sku),
    remaining: Math.max(0, l.quantityShipped || l.quantityReceived || 0),
  }));
  eligible.sort((a, b) => {
    const at = a.createdAt?.getTime() ?? 0;
    const bt = b.createdAt?.getTime() ?? 0;
    return at - bt || a.shipmentId.localeCompare(b.shipmentId);
  });
  const addedPool = shipmentsEligibleForPrepAllocation(opts.addedToShipment ?? []).map((l) => ({
    ...l,
    asin: normAsin(l.asin),
    sku: normSku(l.sku),
    remaining: Math.max(0, l.quantityShipped || l.quantityReceived || 0),
  }));
  addedPool.sort((a, b) => {
    const at = a.createdAt?.getTime() ?? 0;
    const bt = b.createdAt?.getTime() ?? 0;
    return at - bt || a.shipmentId.localeCompare(b.shipmentId);
  });

  const lots = [...checkedIn].sort((a, b) => {
    const ad = a.dateReceivedIso ?? '9999-99-99';
    const bd = b.dateReceivedIso ?? '9999-99-99';
    return ad.localeCompare(bd) || a.sheetRow - b.sheetRow;
  });

  const unshipped: PrepUnshippedLot[] = [];
  const allLots: PrepLot[] = [];
  const consume = (
    pool: Array<{ remaining: number; asin: string | null; sku: string | null; createdAt: Date | null; shipmentId: string }>,
    lot: PrepInboundSheetRow,
    received: number,
  ) => {
    let need = received;
    let allocated = 0;
    const matched: string[] = [];
    if (!lot.dateReceivedIso || need <= 0) return { allocated, matched };
    for (const line of pool) {
      if (line.remaining <= 0) continue;
      const lineAsin = line.asin;
      const lotAsin = lot.asin;
      if (lotAsin && lineAsin && lotAsin !== lineAsin) continue;
      if (!lotAsin && !lineAsin) {
        if (!lot.sku || lot.sku !== line.sku) continue;
      } else if (lotAsin && !lineAsin) {
        continue;
      }
      if (!skuCompatible(lot.sku, line.sku)) continue;
      const createdYmd = line.createdAt ? londonYmd(line.createdAt) : null;
      if (!createdYmd || createdYmd < lot.dateReceivedIso) continue;
      const take = Math.min(need, line.remaining);
      if (take <= 0) continue;
      line.remaining -= take;
      need -= take;
      allocated += take;
      if (!matched.includes(line.shipmentId)) matched.push(line.shipmentId);
      if (need <= 0) break;
    }
    return { allocated, matched };
  };

  const pushLot = (
    lot: PrepInboundSheetRow,
    received: number,
    allocated: number,
    added: number,
    matched: string[],
  ) => {
    const qtyUnshipped = Math.max(0, received - allocated);
    const waitingFrom =
      lot.dateReceivedIso ?? (!lot.checkedIn || received <= 0 ? lot.inboundDateIso : null);
    const days = waitingFrom != null ? daysBetweenIso(waitingFrom, today) : null;
    const stage: PrepLotStage = !lot.checkedIn || received <= 0
      ? 'not_arrived'
      : qtyUnshipped <= 0
        ? 'closed'
        : added > allocated
          ? 'added_to_shipment'
          : 'at_prep';
    const row: PrepLot = {
      asin: lot.asin,
      sku: lot.sku,
      productName: lot.productName,
      orderReference: lot.orderReference,
      supplier: lot.supplier,
      inboundDate: lot.inboundDate,
      dateReceived: lot.dateReceived,
      daysAtPrep: days,
      qtyExpected: lot.qtyExpected,
      qtyReceived: received,
      qtyOnShipments: allocated,
      qtyAddedToShipment: added,
      qtyUnshipped,
      checkInStatus: lot.checkInStatus,
      location: lot.location,
      checkInTracking: lot.checkInTracking,
      notes: lot.notes,
      matchedShipmentIds: matched,
      stage,
      discrepancies: lot.discrepancies,
      damages: lot.damages,
    };
    allLots.push(row);
    if (stage !== 'at_prep') return;
    if (days != null && days < minDays) return;
    const { stage: _stage, discrepancies: _d, damages: _dmg, ...open } = row;
    void _stage;
    void _d;
    void _dmg;
    unshipped.push(open);
  };

  for (const row of opts.rows) {
    if (!row.asin && !row.sku) continue;
    if (!row.checkedIn) pushLot(row, 0, 0, 0, []);
  }

  for (const lot of lots) {
    const received = Math.max(0, lot.qtyReceived ?? 0);
    const amazon = consume(eligible, lot, received);
    const added = consume(addedPool, lot, received);
    pushLot(lot, received, amazon.allocated, added.allocated, amazon.matched);
  }

  const checkedInUnits = checkedIn.reduce((s, r) => s + Math.max(0, r.qtyReceived ?? 0), 0);
  return {
    checkedInLots: checkedIn.length,
    checkedInUnits,
    unshipped,
    lots: allLots,
    notCheckedIn,
    unresolved,
  };
}

/**
 * When the same Amazon shipment id is stored under more than one user in the org,
 * keep the copy with the most item lines, then the most units sent.
 */
/**
 * Blue30 billing month tabs list stock already added to a shipment.
 * Header sits around row 6. Blank date / shipment id cells continue the shipment above.
 */
export function parsePrepAddedToShipmentRows(values: string[][]): PrepShipmentAllocLine[] {
  let headerRow = -1;
  for (let r = 0; r < Math.min(values.length, 20); r++) {
    const header = (values[r] ?? []).map((h) => String(h ?? ''));
    const shipmentIdx = findHeaderColumnIndex(header, ['Shipment ID', 'ShipmentID', 'Shipment']);
    const asinIdx = findAsinColumnIndex(header);
    if (shipmentIdx >= 0 && asinIdx >= 0) {
      headerRow = r;
      break;
    }
  }
  if (headerRow < 0) return [];
  const header = (values[headerRow] ?? []).map((h) => String(h ?? ''));
  const dateIdx = findHeaderColumnIndex(header, ['Date']);
  const shipmentIdx = findHeaderColumnIndex(header, ['Shipment ID', 'ShipmentID', 'Shipment']);
  const nameIdx = findHeaderColumnIndex(header, ['Product', 'Amazon Product Name', 'Product Name']);
  const asinIdx = findAsinColumnIndex(header);
  const skuIdx = findHeaderColumnIndex(header, ['SKU', 'Seller SKU']);
  const qtyIdx = findHeaderColumnIndex(header, ['Q', 'Quantity', 'Qty', 'Units']);
  const out: PrepShipmentAllocLine[] = [];
  let carryDate: Date | null = null;
  let carryShipment = '';
  for (let r = headerRow + 1; r < values.length; r++) {
    const row = values[r] ?? [];
    const dateRaw = dateIdx >= 0 ? String(row[dateIdx] ?? '').trim() : '';
    const shipmentRaw = shipmentIdx >= 0 ? String(row[shipmentIdx] ?? '').trim() : '';
    const parsed = dateRaw ? parsePrepSheetDate(dateRaw) : null;
    if (parsed) {
      const [y, m, d] = parsed.iso.split('-').map((n) => Number(n));
      carryDate = new Date(Date.UTC(y, m - 1, d, 12));
    }
    if (shipmentRaw && /fba/i.test(shipmentRaw)) carryShipment = shipmentRaw;
    const asin = normAsin(asinIdx >= 0 ? String(row[asinIdx] ?? '') : '');
    const sku = normSku(skuIdx >= 0 ? String(row[skuIdx] ?? '') : '');
    const name = nameIdx >= 0 ? String(row[nameIdx] ?? '').trim() : '';
    const qty = qtyIdx >= 0 ? Number(String(row[qtyIdx] ?? '').replace(/,/g, '')) : 0;
    if ((!asin && !sku && !name) || !Number.isFinite(qty) || qty <= 0) continue;
    if (!carryShipment) continue;
    out.push({
      shipmentId: carryShipment,
      status: 'WORKING',
      createdAt: carryDate,
      unitsReceived: 0,
      asin,
      sku,
      quantityShipped: Math.round(qty),
      quantityReceived: 0,
    });
  }
  return out;
}

export function pickRichestShipmentCopies<
  T extends { shipmentId: string; lineCount: number; unitsSent: number; updatedAtMs: number },
>(rows: T[]): T[] {
  const best = new Map<string, T>();
  for (const row of rows) {
    const id = row.shipmentId.trim();
    if (!id) continue;
    const prev = best.get(id);
    if (!prev) {
      best.set(id, row);
      continue;
    }
    const richer =
      row.lineCount > prev.lineCount ||
      (row.lineCount === prev.lineCount && row.unitsSent > prev.unitsSent) ||
      (row.lineCount === prev.lineCount &&
        row.unitsSent === prev.unitsSent &&
        row.updatedAtMs > prev.updatedAtMs);
    if (richer) best.set(id, row);
  }
  return [...best.values()];
}
