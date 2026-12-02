/** Slow upward step applied to every repricer rule. */

export const WALK_UP_FRACTION = 0.03;

/** Stable 6–12 hours for this SKU so the catalogue does not all move at once. */
export function walkUpIntervalMs(productId: string): number {
  const hours = 6 + (hash(productId, 31) % 7);
  return hours * 60 * 60 * 1000;
}

/** Stable multiple in 1.10–1.20 for this SKU. */
export function walkUpKeepaMultiple(productId: string): number {
  return Math.round((1.1 + (hash(productId, 33) % 11) / 100) * 100) / 100;
}

export function walkUpCeiling(opts: {
  maxListPrice: number | null;
  boundsMaxPrice: number | null;
  keepaAvg90: number | null;
  multiple: number;
}): number | null {
  const caps: number[] = [];
  for (const n of [opts.maxListPrice, opts.boundsMaxPrice]) {
    if (n != null && Number.isFinite(n) && n > 0) caps.push(n);
  }
  if (opts.keepaAvg90 != null && Number.isFinite(opts.keepaAvg90) && opts.keepaAvg90 > 0) {
    caps.push(opts.keepaAvg90 * opts.multiple);
  }
  if (caps.length === 0) return null;
  return Math.min(...caps);
}

/**
 * Raise `current` by 3% toward the ceiling when the interval has elapsed.
 * A competitive price below current is left alone. A higher competitive
 * target is kept. The first observation only starts the clock.
 */
export function applyPriceWalkUp(opts: {
  productId: string;
  current: number | null;
  nextPrice: number | null;
  ceiling: number | null;
  lastWalkUpAt: Date | null;
  now: Date;
}): { nextPrice: number | null; walked: boolean; arm: boolean } {
  const unchanged = { nextPrice: opts.nextPrice, walked: false, arm: false };
  if (opts.current == null || !Number.isFinite(opts.current) || opts.current <= 0) return unchanged;
  if (opts.ceiling == null || !Number.isFinite(opts.ceiling) || opts.ceiling <= opts.current + 0.009) {
    return unchanged;
  }
  if (opts.lastWalkUpAt == null) {
    return { nextPrice: opts.nextPrice, walked: false, arm: true };
  }
  if (opts.now.getTime() - opts.lastWalkUpAt.getTime() < walkUpIntervalMs(opts.productId)) {
    return unchanged;
  }
  const proposed =
    opts.nextPrice != null && Number.isFinite(opts.nextPrice) ? opts.nextPrice : opts.current;
  if (proposed < opts.current - 0.005) return unchanged;

  const stepped = Math.min(opts.current * (1 + WALK_UP_FRACTION), opts.ceiling);
  const raised = Math.max(proposed, stepped);
  const capped = Math.min(raised, opts.ceiling);
  const rounded = Math.round(capped * 100) / 100;
  if (rounded <= opts.current + 0.005) return unchanged;
  return { nextPrice: rounded, walked: true, arm: false };
}

function hash(value: string, seed: number): number {
  let h = 0;
  for (let i = 0; i < value.length; i++) h = (h * seed + value.charCodeAt(i)) >>> 0;
  return h;
}
