export type FeeModel = { k: number; b: number } | null;

export function priceForNet(targetNet: number, model: FeeModel, flatFee: number): number | null {
  if (!Number.isFinite(targetNet) || targetNet <= 0) return null;
  if (model && Number.isFinite(model.k) && model.k >= 0 && model.k < 0.95) {
    return (targetNet + model.b) / (1 - model.k);
  }
  const fee = Number.isFinite(flatFee) && flatFee > 0 ? flatFee : 0;
  return targetNet + fee;
}

export function roundUpPenny(n: number): number {
  return Math.ceil((n - 1e-9) * 100) / 100;
}

/** Highest of SKU min, ROI floor, profit floor, and break-even + buffer. */
export function protectedFloor(opts: {
  cost: number | null;
  feeModel: FeeModel;
  flatFee: number | null;
  skuMin: number | null;
  minRoiPct: number | null;
  minProfit: number | null;
  buffer: number;
}): number | null {
  const cost = opts.cost;
  if (cost == null || !Number.isFinite(cost) || cost <= 0) return positive(opts.skuMin);
  const fee = opts.flatFee != null && Number.isFinite(opts.flatFee) ? Math.abs(opts.flatFee) : 0;
  const floors: number[] = [];
  const sku = positive(opts.skuMin);
  if (sku != null) floors.push(sku);
  if (opts.minRoiPct != null && Number.isFinite(opts.minRoiPct)) {
    const p = priceForNet(cost * (1 + opts.minRoiPct / 100), opts.feeModel, fee);
    if (p != null && p > 0) floors.push(p);
  }
  if (opts.minProfit != null && Number.isFinite(opts.minProfit) && opts.minProfit > 0) {
    const p = priceForNet(cost + opts.minProfit, opts.feeModel, fee);
    if (p != null && p > 0) floors.push(p);
  }
  const buffer = Number.isFinite(opts.buffer) && opts.buffer > 0 ? opts.buffer : 0;
  const breakEven = priceForNet(cost + buffer, opts.feeModel, fee);
  if (breakEven != null && breakEven > 0) floors.push(breakEven);
  if (!floors.length) return null;
  return roundUpPenny(Math.max(...floors));
}

export function cogsFrozen(cost: number | null, price: number | null): boolean {
  if (cost == null || !Number.isFinite(cost) || cost < 0.5) return true;
  if (price != null && Number.isFinite(price) && price > 0 && cost < price * 0.05) return true;
  return false;
}

/**
 * Part 1. Returns the only price that may be sent.
 * A drop is limited to maxDropPct and blocked during cooldown.
 * Floor beats every ceiling. null nextPrice means do not send a change.
 */
export function enforceProtection(opts: {
  current: number | null;
  proposed: number | null;
  floor: number | null;
  maxDropPct: number;
  inCooldown: boolean;
}): { price: number | null; reason: string | null } {
  const current = opts.current;
  let proposed = opts.proposed;
  const floor = opts.floor;
  if (current == null || !Number.isFinite(current) || current <= 0) {
    return { price: proposed, reason: null };
  }
  if (proposed == null || !Number.isFinite(proposed)) proposed = current;

  const maxDrop = Number.isFinite(opts.maxDropPct) && opts.maxDropPct > 0 ? opts.maxDropPct : 3;
  const dropFloor = roundUpPenny(current * (1 - maxDrop / 100));
  if (proposed < current - 0.009) {
    if (opts.inCooldown) {
      proposed = current;
    } else if (proposed < dropFloor - 0.009) {
      proposed = dropFloor;
    }
  }

  if (floor != null && proposed < floor - 0.009) {
    proposed = floor;
  }
  proposed = roundUpPenny(proposed);
  if (floor != null && proposed < floor - 0.009) {
    return { price: null, reason: 'blocked_below_floor' };
  }
  if (Math.round(proposed * 100) === Math.round(current * 100)) {
    return { price: current, reason: null };
  }
  return { price: proposed, reason: floor != null && proposed <= floor + 0.001 ? 'floor_above_max' : null };
}

/** Cap a price at the SKU maximum. The protected floor still wins if it sits above that maximum. */
export function applySkuMax(
  price: number | null,
  skuMax: number | null,
  floor: number | null,
): number | null {
  if (price == null || !Number.isFinite(price)) return price;
  if (skuMax == null || !Number.isFinite(skuMax) || skuMax <= 0) return price;
  const cap = Math.floor(skuMax * 100) / 100;
  if (floor != null && Number.isFinite(floor) && floor > cap + 0.009) return price;
  if (price > cap + 0.001) return floor != null && floor > cap ? floor : cap;
  return price;
}

function positive(n: number | null): number | null {
  return n != null && Number.isFinite(n) && n > 0 ? n : null;
}
