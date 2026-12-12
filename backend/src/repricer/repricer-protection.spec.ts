import { applySkuMax, cogsFrozen, enforceProtection, protectedFloor } from './repricer-protection';
import { decideSmart, toggleSmartRule } from './repricer-smart';

const model = { k: 0.2, b: 3 };

describe('price protection', () => {
  it('uses the highest floor and rounds up', () => {
    const floor = protectedFloor({
      cost: 10,
      feeModel: model,
      flatFee: 5,
      skuMin: 20,
      minRoiPct: 15,
      minProfit: 1,
      buffer: 2,
    });
    expect(floor).not.toBeNull();
    expect(floor!).toBeGreaterThanOrEqual(20);
  });

  it('floor beats a lower max by keeping the floor price', () => {
    const floor = protectedFloor({
      cost: 50,
      feeModel: null,
      flatFee: 10,
      skuMin: 80,
      minRoiPct: null,
      minProfit: null,
      buffer: 2,
    });
    const out = enforceProtection({
      current: 70,
      proposed: 60,
      floor,
      maxDropPct: 3,
      inCooldown: false,
    });
    expect(out.price).toBe(floor);
    expect(out.reason).toBe('floor_above_max');
  });

  it('freezes bad COGS', () => {
    expect(cogsFrozen(null, 20)).toBe(true);
    expect(cogsFrozen(0.2, 20)).toBe(true);
    expect(cogsFrozen(1, 40)).toBe(true);
    expect(cogsFrozen(10, 40)).toBe(false);
  });

  it('limits a drop to 3% and never under the floor', () => {
    const out = enforceProtection({
      current: 100,
      proposed: 50,
      floor: 90,
      maxDropPct: 3,
      inCooldown: false,
    });
    expect(out.price).toBeGreaterThanOrEqual(90);
    expect(out.price!).toBeLessThanOrEqual(97);
  });

  it('never lets a price pass the SKU maximum', () => {
    expect(applySkuMax(42.5, 30, 20)).toBe(30);
    expect(applySkuMax(28, 30, 20)).toBe(28);
    expect(applySkuMax(42.5, 30, 35)).toBe(42.5);
  });

  it('blocks a price that is still under the floor', () => {
    const out = enforceProtection({
      current: 10,
      proposed: 9,
      floor: 12,
      maxDropPct: 50,
      inCooldown: false,
    });
    expect(out.price == null || out.price >= 12).toBe(true);
  });
});

describe('smart repricing', () => {
  const base = {
    current: 20,
    normalTarget: 18,
    protectedFloor: 15,
    ceiling: 30,
    weOwnBuyBox: false,
    offerCount: 4,
    offersWithin2Pct: 2,
    offersWithin5Pct: 3,
    estMonthlySales: 90,
    daysOfCover: 30,
    daysLeft: 40,
    hoursSinceRaise: 10,
    salesFellByHalf: false,
    stepUpPct: 3,
    hasSnapshot: true,
  };

  it('A raises when we own the buy box and nobody is within 2%', () => {
    const out = decideSmart({ ...base, weOwnBuyBox: true, offersWithin2Pct: 0 });
    expect(out.branch).toBe('A');
    expect(out.price).toBeGreaterThan(20);
    expect(out.price).toBeGreaterThanOrEqual(15);
  });

  it('B does not lower the price when cover is short', () => {
    const out = decideSmart({ ...base, daysOfCover: 5, normalTarget: 16 });
    expect(out.branch).toBe('B');
    expect(out.price).toBeGreaterThanOrEqual(20);
  });

  it('C competes when overstocked but stays on the floor', () => {
    const out = decideSmart({ ...base, daysOfCover: 60, normalTarget: 10 });
    expect(out.branch).toBe('C');
    expect(out.price).toBeGreaterThanOrEqual(15);
  });

  it('D holds when crowded and slow', () => {
    const out = decideSmart({ ...base, offersWithin5Pct: 9, estMonthlySales: 20, normalTarget: 16 });
    expect(out.branch).toBe('D');
    expect(out.reason).toBe('crowded_low_velocity');
    expect(out.price).toBeGreaterThanOrEqual(20);
  });

  it('E uses the normal target when data is missing', () => {
    const out = decideSmart({ ...base, hasSnapshot: false, normalTarget: 22 });
    expect(out.branch).toBe('E');
    expect(out.price).toBe(22);
  });

  it('no branch can price under the floor', () => {
    const cases = [
      { ...base, weOwnBuyBox: true, offersWithin2Pct: 0, salesFellByHalf: true, ceiling: 10 },
      { ...base, daysOfCover: 5, normalTarget: 1 },
      { ...base, daysOfCover: 80, normalTarget: 1 },
      { ...base, offersWithin5Pct: 12, estMonthlySales: 5, normalTarget: 1 },
      { ...base, hasSnapshot: false, normalTarget: 1 },
    ];
    for (const c of cases) {
      expect(decideSmart(c).price).toBeGreaterThanOrEqual(c.protectedFloor);
    }
  });

  it('toggle restores the previous rule', () => {
    const on = toggleSmartRule({
      enabled: true,
      currentRuleId: 'rule-15',
      previousRuleId: null,
      smartRuleId: 'smart',
    });
    expect(on).toEqual({ ruleSetId: 'smart', previousRuleId: 'rule-15' });
    const off = toggleSmartRule({
      enabled: false,
      currentRuleId: 'smart',
      previousRuleId: on.previousRuleId,
      smartRuleId: 'smart',
    });
    expect(off.ruleSetId).toBe('rule-15');
  });
});
