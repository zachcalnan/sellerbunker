export type SmartBranch = 'A' | 'B' | 'C' | 'D' | 'E';

export type SmartInputs = {
  current: number;
  normalTarget: number | null;
  protectedFloor: number;
  ceiling: number | null;
  weOwnBuyBox: boolean;
  offerCount: number | null;
  offersWithin2Pct: number | null;
  offersWithin5Pct: number | null;
  estMonthlySales: number | null;
  daysOfCover: number | null;
  daysLeft: number | null;
  hoursSinceRaise: number | null;
  salesFellByHalf: boolean;
  stepUpPct: number;
  hasSnapshot: boolean;
  buyBoxPrice?: number | null;
  lowestCompetitor?: number | null;
  /** Keep the current price instead of matching the Buy Box. */
  stayHigh?: boolean;
};

export function marketMatchPrice(
  buyBoxPrice: number | null | undefined,
  lowestCompetitor: number | null | undefined,
): number | null {
  if (buyBoxPrice != null && Number.isFinite(buyBoxPrice) && buyBoxPrice > 0) return buyBoxPrice;
  if (lowestCompetitor != null && Number.isFinite(lowestCompetitor) && lowestCompetitor > 0) {
    return lowestCompetitor;
  }
  return null;
}

/** Skip the 3% walk-up when we do not hold the Buy Box and the price is already above the market. */
export function shouldSkipMarketWalkUp(opts: {
  weOwnBuyBox: boolean;
  current: number | null;
  buyBoxPrice: number | null;
  lowestCompetitor: number | null;
}): boolean {
  if (opts.weOwnBuyBox) return false;
  if (opts.current == null || !Number.isFinite(opts.current)) return false;
  const market = marketMatchPrice(opts.buyBoxPrice, opts.lowestCompetitor);
  return market != null && opts.current > market + 0.009;
}

/** A walk-up must not pass the Buy Box (or lowest competitor) when we do not hold it. */
export function capWalkUpAtMarket(opts: {
  weOwnBuyBox: boolean;
  current: number | null;
  nextPrice: number | null;
  buyBoxPrice: number | null;
  lowestCompetitor: number | null;
}): number | null {
  if (opts.nextPrice == null || !Number.isFinite(opts.nextPrice)) return opts.nextPrice;
  if (opts.weOwnBuyBox) return opts.nextPrice;
  const market = marketMatchPrice(opts.buyBoxPrice, opts.lowestCompetitor);
  if (market == null || opts.current == null || !Number.isFinite(opts.current)) return opts.nextPrice;
  if (opts.current <= market + 0.009 && opts.nextPrice > market + 0.009) {
    return Math.round(market * 100) / 100;
  }
  return opts.nextPrice;
}

export function countOffersWithin2Pct(prices: number[], current: number): number {
  if (!Number.isFinite(current) || current <= 0) return 0;
  return prices.filter((price) => Number.isFinite(price) && Math.abs(price - current) <= current * 0.02 + 1e-9)
    .length;
}

export function smartCeiling(maxPrice: number | null, keepaAvg90: number | null): number | null {
  const caps: number[] = [];
  if (maxPrice != null && maxPrice > 0) caps.push(maxPrice);
  if (keepaAvg90 != null && keepaAvg90 > 0) caps.push(keepaAvg90 * 1.15);
  if (!caps.length) return null;
  return Math.min(...caps);
}

export function q4Multiplier(month: number, configured: number): number {
  const mult = Number.isFinite(configured) && configured > 0 ? configured : 1.5;
  return month === 12 ? mult : 1;
}

export function expectedDailySales(opts: {
  unitsSold30d: number;
  estMonthlySales: number | null;
  offersWithin5Pct: number | null;
  buyBoxShare: number | null;
  multiplier: number;
}): number {
  const own = Math.max(0, opts.unitsSold30d) / 30;
  const market =
    opts.estMonthlySales != null && opts.estMonthlySales > 0
      ? opts.estMonthlySales /
        30 /
        Math.max(1, opts.offersWithin5Pct ?? 1) *
        Math.max(0, Math.min(1, opts.buyBoxShare ?? 0))
      : 0;
  return Math.max(own, market) * (opts.multiplier > 0 ? opts.multiplier : 1);
}

/** Always returns a price at or above protectedFloor. */
export function decideSmart(input: SmartInputs): { price: number; branch: SmartBranch; reason: string } {
  const floor = input.protectedFloor;
  const current = input.current;
  const ceiling =
    input.ceiling != null && input.ceiling > 0 ? Math.max(input.ceiling, floor) : null;
  const cap = (n: number) => {
    let p = Math.max(n, floor);
    if (ceiling != null) p = Math.min(p, ceiling);
    if (p < floor) p = floor;
    return Math.ceil((p - 1e-9) * 100) / 100;
  };

  const matchMarket = (): number => {
    if (input.stayHigh) return Math.max(current, floor);
    const market = marketMatchPrice(input.buyBoxPrice, input.lowestCompetitor);
    if (market == null) return Math.max(current, floor);
    return Math.max(market, floor);
  };

  if (!input.hasSnapshot) {
    return { price: cap(matchMarket()), branch: 'E', reason: 'missing_data' };
  }

  const within2 = input.offersWithin2Pct ?? 0;
  const alone = (input.offerCount ?? 1) <= 1;
  const step = Number.isFinite(input.stepUpPct) && input.stepUpPct > 0 ? input.stepUpPct : 3;
  const canRaise = input.hoursSinceRaise == null || input.hoursSinceRaise >= 8;

  const raise = (): number => {
    if (!canRaise) return current;
    if (input.salesFellByHalf) return Math.max(floor, current / (1 + step / 100));
    return current * (1 + step / 100);
  };

  if (alone || (input.weOwnBuyBox && within2 === 0)) {
    return { price: cap(raise()), branch: 'A', reason: input.salesFellByHalf ? 'A_step_back' : 'A_step_up' };
  }

  const lowStock =
    (input.daysOfCover != null && input.daysOfCover < 14) ||
    (input.daysOfCover != null &&
      input.daysLeft != null &&
      input.daysLeft > 0 &&
      input.daysOfCover < input.daysLeft / 2);
  if (lowStock) {
    const up = raise();
    const price = up + 0.009 < current ? current : up;
    return { price: cap(Math.max(price, current)), branch: 'B', reason: 'B_low_stock' };
  }

  const over =
    (input.daysOfCover != null && input.daysOfCover > 45) ||
    (input.daysOfCover != null && input.daysLeft != null && input.daysOfCover > input.daysLeft);
  if (over) {
    return { price: cap(matchMarket()), branch: 'C', reason: 'C_overstock' };
  }

  const crowded =
    (input.offersWithin5Pct ?? 0) >= 8 &&
    input.estMonthlySales != null &&
    input.estMonthlySales < 40;
  if (crowded) {
    return { price: cap(Math.max(current, floor)), branch: 'D', reason: 'crowded_low_velocity' };
  }

  return { price: cap(matchMarket()), branch: 'E', reason: 'E_normal' };
}

export function toggleSmartRule(opts: {
  enabled: boolean;
  currentRuleId: string | null;
  previousRuleId: string | null;
  smartRuleId: string;
}): { ruleSetId: string | null; previousRuleId: string | null } {
  if (opts.enabled) {
    const previous =
      opts.currentRuleId && opts.currentRuleId !== opts.smartRuleId
        ? opts.currentRuleId
        : opts.previousRuleId;
    return { ruleSetId: opts.smartRuleId, previousRuleId: previous };
  }
  return {
    ruleSetId: opts.previousRuleId,
    previousRuleId: null,
  };
}
