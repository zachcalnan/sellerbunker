export const OPEN_INBOUND_STATUSES = [
  'WORKING',
  'SHIPPED',
  'IN_TRANSIT',
  'DELIVERED',
  'CHECKED_IN',
  'RECEIVING',
] as const;

export const CLOSED_INBOUND_STATUSES = ['CLOSED'] as const;

export const INBOUND_OVERDUE_MS = 10 * 24 * 60 * 60 * 1000;
export const CLOSED_SHORT_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

export type InboundProblemLine = {
  sellerSku: string;
  fnsku?: string | null;
  quantityShipped: number;
  quantityReceived: number;
};

export type InboundProblemShipment = {
  shipmentId: string;
  shipmentStatus?: string | null;
  deliveryDate?: Date | string | null;
  lastUpdatedDate?: Date | string | null;
  updatedAt?: Date | string | null;
  itemLines: InboundProblemLine[];
};

export type InboundProblem = {
  shipmentId: string;
  sku: string;
  status: string;
  shipped: number;
  received: number;
  late: boolean;
};

function asTime(v: Date | string | null | undefined): number | null {
  if (v == null) return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}

function shipmentFreshness(shipment: InboundProblemShipment): number {
  return Math.max(
    asTime(shipment.updatedAt) ?? 0,
    asTime(shipment.lastUpdatedDate) ?? 0,
    asTime(shipment.deliveryDate) ?? 0,
  );
}

function lineKey(shipmentId: string, line: InboundProblemLine): string {
  return `${shipmentId}|${line.sellerSku}|${line.fnsku ?? ''}`;
}

/** Keep the newest copy of each Amazon shipment line across duplicate seller logins. */
export function dedupeInboundShipments(
  shipments: InboundProblemShipment[],
): InboundProblemShipment[] {
  const bestShipment = new Map<string, InboundProblemShipment>();
  for (const shipment of shipments) {
    const id = String(shipment.shipmentId ?? '').trim();
    if (!id) continue;
    const prev = bestShipment.get(id);
    if (!prev || shipmentFreshness(shipment) >= shipmentFreshness(prev)) {
      bestShipment.set(id, shipment);
    }
  }

  const linesByShipment = new Map<string, Map<string, InboundProblemLine>>();
  for (const shipment of bestShipment.values()) {
    const id = String(shipment.shipmentId);
    const lines = linesByShipment.get(id) ?? new Map<string, InboundProblemLine>();
    for (const line of shipment.itemLines ?? []) {
      lines.set(lineKey(id, line), line);
    }
    linesByShipment.set(id, lines);
  }

  return [...bestShipment.values()].map((shipment) => ({
    ...shipment,
    itemLines: [...(linesByShipment.get(String(shipment.shipmentId))?.values() ?? [])],
  }));
}

function isOverdue(shipment: InboundProblemShipment, now: Date): boolean {
  const due =
    asTime(shipment.deliveryDate) ??
    asTime(shipment.lastUpdatedDate) ??
    asTime(shipment.updatedAt);
  return due != null && now.getTime() - due > INBOUND_OVERDUE_MS;
}

function closedRecently(shipment: InboundProblemShipment, now: Date): boolean {
  const closedAt =
    asTime(shipment.lastUpdatedDate) ??
    asTime(shipment.updatedAt) ??
    asTime(shipment.deliveryDate);
  return closedAt != null && now.getTime() - closedAt <= CLOSED_SHORT_LOOKBACK_MS;
}

export function listInboundProblems(
  shipments: InboundProblemShipment[],
  now: Date = new Date(),
): InboundProblem[] {
  const out: InboundProblem[] = [];
  for (const shipment of dedupeInboundShipments(shipments)) {
    const status = String(shipment.shipmentStatus ?? '').toUpperCase();
    const open = (OPEN_INBOUND_STATUSES as readonly string[]).includes(status);
    const closed = (CLOSED_INBOUND_STATUSES as readonly string[]).includes(status);
    const overdue = open && isOverdue(shipment, now);
    const recentClosed = closed && closedRecently(shipment, now);
    if (!overdue && !recentClosed) continue;
    for (const line of shipment.itemLines ?? []) {
      const shipped = Number(line.quantityShipped ?? 0);
      const received = Number(line.quantityReceived ?? 0);
      if (!(received < shipped)) continue;
      out.push({
        shipmentId: shipment.shipmentId,
        sku: line.sellerSku,
        status,
        shipped,
        received,
        late: overdue,
      });
    }
  }
  return out;
}

export function countInboundProblems(
  shipments: InboundProblemShipment[],
  now: Date = new Date(),
): number {
  return listInboundProblems(shipments, now).length;
}
