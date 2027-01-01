/** Units from a shipment that have become sellable, including units later sold. */
export function unitsReachedAvailable(args: {
  sent: number;
  priorAvailable: number;
  currentAvailable: number;
  soldSince: number;
}): number {
  const sent = Math.max(0, Math.floor(args.sent) || 0);
  const prior = Math.max(0, Math.floor(args.priorAvailable) || 0);
  const current = Math.max(0, Math.floor(args.currentAvailable) || 0);
  const sold = Math.max(0, Math.floor(args.soldSince) || 0);
  const gained = Math.max(0, current + sold - prior);
  return Math.min(sent, gained);
}

export type ReachedAvailableShipment = {
  shipmentKey: string;
  startMs: number | null;
  lines: Array<{
    lineId: string;
    sku: string;
    sent: number;
    received: number;
  }>;
};

/**
 * Attribute SKU sellable units to the shipments that checked them in.
 * Newer shipments claim their own gain first so a later inbound cannot
 * make an earlier short receipt look available.
 */
export function allocateReachedAvailableByLine(args: {
  shipments: ReachedAvailableShipment[];
  gainedForSkuSince: (sku: string, startMs: number) => number;
}): Map<string, number> {
  const out = new Map<string, number>();
  const skus = new Set<string>();
  for (const shipment of args.shipments) {
    for (const line of shipment.lines) {
      out.set(line.lineId, 0);
      if (line.sku) skus.add(line.sku);
    }
  }

  for (const sku of skus) {
    const relevant = args.shipments
      .filter(
        (shipment) =>
          shipment.startMs != null &&
          shipment.lines.some((line) => line.sku === sku),
      )
      .sort(
        (a, b) =>
          b.startMs! - a.startMs! || b.shipmentKey.localeCompare(a.shipmentKey),
      );

    let claimed = 0;
    for (const shipment of relevant) {
      const lines = shipment.lines.filter((line) => line.sku === sku);
      const sent = lines.reduce(
        (sum, line) => sum + Math.max(0, Math.floor(line.sent) || 0),
        0,
      );
      const received = lines.reduce(
        (sum, line) => sum + Math.max(0, Math.floor(line.received) || 0),
        0,
      );
      const gained = Math.max(
        0,
        Math.floor(args.gainedForSkuSince(sku, shipment.startMs!)) || 0,
      );
      const allocate = Math.min(sent, received, Math.max(0, gained - claimed));
      claimed += allocate;

      let left = allocate;
      for (const line of lines) {
        const cap = Math.min(
          Math.max(0, Math.floor(line.sent) || 0),
          Math.max(0, Math.floor(line.received) || 0),
        );
        const take = Math.min(cap, left);
        out.set(line.lineId, take);
        left -= take;
      }
    }
  }

  return out;
}

function utcDayMs(d: Date): number {
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function availableQtyOnOrBefore(
  days: Array<{ day: Date; availableQty: number }> | undefined,
  day: Date,
): number | null {
  const target = utcDayMs(day);
  let best = -1;
  let qty: number | null = null;
  for (const row of days ?? []) {
    const t = utcDayMs(row.day);
    if (t <= target && t >= best) {
      best = t;
      qty = Math.max(0, Math.floor(row.availableQty) || 0);
    }
  }
  return qty;
}

function priorAvailableBefore(
  days: Array<{ day: Date; availableQty: number }> | undefined,
  before: Date,
): number {
  const beforeDay = utcDayMs(before);
  let best = -1;
  let qty = 0;
  for (const row of days ?? []) {
    const t = utcDayMs(row.day);
    if (t < beforeDay && t >= best) {
      best = t;
      qty = Math.max(0, Math.floor(row.availableQty) || 0);
    }
  }
  return qty;
}

function soldBetween(
  sales: Array<{ sku: string; orderDate: Date; quantity: number }>,
  sku: string,
  startMs: number,
  endExclusiveMs: number,
): number {
  let qty = 0;
  for (const row of sales) {
    if (row.sku !== sku) continue;
    const t = row.orderDate.getTime();
    if (t >= startMs && t < endExclusiveMs) qty += Math.max(0, row.quantity || 0);
  }
  return qty;
}

/**
 * First UTC day on which every sent unit from this shipment had become
 * available, including units later sold. Null until that happens.
 */
export function firstDatesAllShipmentUnitsAvailable(args: {
  shipments: ReachedAvailableShipment[];
  availabilityBySku: Map<string, Array<{ day: Date; availableQty: number }>>;
  sales: Array<{ sku: string; orderDate: Date; quantity: number }>;
  currentAvailableBySku: Map<string, number>;
  today?: Date;
}): Map<string, Date | null> {
  const out = new Map<string, Date | null>();
  for (const shipment of args.shipments) out.set(shipment.shipmentKey, null);

  const today = args.today ?? new Date();
  const todayMs = utcDayMs(today);
  const daySet = new Set<number>([todayMs]);
  for (const rows of args.availabilityBySku.values()) {
    for (const row of rows) daySet.add(utcDayMs(row.day));
  }
  for (const sale of args.sales) daySet.add(utcDayMs(sale.orderDate));
  const days = [...daySet].sort((a, b) => a - b);

  for (const dayMs of days) {
    const day = new Date(dayMs);
    const endExclusiveMs = dayMs + 24 * 60 * 60 * 1000;
    const availableBySku = new Map<string, number>();
    for (const [sku, rows] of args.availabilityBySku) {
      const historical = availableQtyOnOrBefore(rows, day);
      if (historical != null) availableBySku.set(sku, historical);
    }
    if (dayMs === todayMs) {
      for (const [sku, qty] of args.currentAvailableBySku) {
        availableBySku.set(
          sku,
          Math.max(availableBySku.get(sku) ?? 0, Math.max(0, qty || 0)),
        );
      }
    }

    const allocated = allocateReachedAvailableByLine({
      shipments: args.shipments,
      gainedForSkuSince: (sku, startMs) => {
        if (startMs > endExclusiveMs - 1) return 0;
        return unitsReachedAvailable({
          sent: Number.MAX_SAFE_INTEGER,
          priorAvailable: priorAvailableBefore(
            args.availabilityBySku.get(sku),
            new Date(startMs),
          ),
          currentAvailable: availableBySku.get(sku) ?? 0,
          soldSince: soldBetween(args.sales, sku, startMs, endExclusiveMs),
        });
      },
    });

    for (const shipment of args.shipments) {
      if (out.get(shipment.shipmentKey) != null) continue;
      if (shipment.startMs == null || dayMs < utcDayMs(new Date(shipment.startMs))) {
        continue;
      }
      const sent = shipment.lines.reduce(
        (sum, line) => sum + Math.max(0, Math.floor(line.sent) || 0),
        0,
      );
      if (sent <= 0) continue;
      let reached = 0;
      for (const line of shipment.lines) {
        reached += allocated.get(line.lineId) ?? 0;
      }
      if (reached >= sent) out.set(shipment.shipmentKey, new Date(dayMs));
    }
  }

  return out;
}

export function firstDateAllShipmentUnitsAvailable(args: {
  shipmentKey: string;
  sent: number;
  shipments: ReachedAvailableShipment[];
  availabilityBySku: Map<string, Array<{ day: Date; availableQty: number }>>;
  sales: Array<{ sku: string; orderDate: Date; quantity: number }>;
  currentAvailableBySku: Map<string, number>;
  today?: Date;
}): Date | null {
  const sent = Math.max(0, Math.floor(args.sent) || 0);
  if (sent <= 0) return null;
  return (
    firstDatesAllShipmentUnitsAvailable({
      shipments: args.shipments,
      availabilityBySku: args.availabilityBySku,
      sales: args.sales,
      currentAvailableBySku: args.currentAvailableBySku,
      today: args.today,
    }).get(args.shipmentKey) ?? null
  );
}

const FINISHED_SHIPMENT_STATUSES = new Set([
  'CANCELLED',
  'DELETED',
  'CLOSED',
  'AVAILABLE',
]);

/**
 * Units Amazon has received on a still-open shipment that are not sellable yet.
 * Closed shipments are finished: their shortfall is missing stock, not units
 * still waiting to become available.
 */
export function unitsWaitingToBecomeAvailable(args: {
  status: string | null | undefined;
  sent: number;
  received: number;
  reachedAvailable: number;
}): number {
  const status = String(args.status ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '_');
  if (FINISHED_SHIPMENT_STATUSES.has(status)) return 0;
  const sent = Math.max(0, Math.floor(args.sent) || 0);
  const received = Math.min(sent, Math.max(0, Math.floor(args.received) || 0));
  const reached = Math.min(received, Math.max(0, Math.floor(args.reachedAvailable) || 0));
  return Math.max(0, received - reached);
}

export function calendarDaysBetween(start: Date, end: Date): number {
  return Math.max(
    0,
    Math.round((utcDayMs(end) - utcDayMs(start)) / (24 * 60 * 60 * 1000)),
  );
}
