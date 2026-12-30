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
