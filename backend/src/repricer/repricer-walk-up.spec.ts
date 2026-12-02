import { applyPriceWalkUp, walkUpCeiling, walkUpIntervalMs, walkUpKeepaMultiple } from './repricer-walk-up';

describe('repricer walk-up', () => {
  const now = new Date('2026-12-02T12:00:00Z');
  const productId = 'sku-1';

  it('picks a stable 6–12h gap and a 1.10–1.20 Keepa multiple', () => {
    const hours = walkUpIntervalMs(productId) / 3_600_000;
    expect(hours).toBeGreaterThanOrEqual(6);
    expect(hours).toBeLessThanOrEqual(12);
    expect(walkUpIntervalMs(productId)).toBe(walkUpIntervalMs(productId));
    const mult = walkUpKeepaMultiple(productId);
    expect(mult).toBeGreaterThanOrEqual(1.1);
    expect(mult).toBeLessThanOrEqual(1.2);
  });

  it('stops at the lower of the max price and the Keepa cap', () => {
    expect(
      walkUpCeiling({
        maxListPrice: 40,
        boundsMaxPrice: null,
        keepaAvg90: 30,
        multiple: 1.2,
      }),
    ).toBe(36);
    expect(
      walkUpCeiling({
        maxListPrice: 20,
        boundsMaxPrice: 50,
        keepaAvg90: 30,
        multiple: 1.2,
      }),
    ).toBe(20);
  });

  it('only starts the clock on the first look', () => {
    const out = applyPriceWalkUp({
      productId,
      current: 10,
      nextPrice: 10,
      ceiling: 20,
      lastWalkUpAt: null,
      now,
    });
    expect(out).toEqual({ nextPrice: 10, walked: false, arm: true });
  });

  it('steps about 3% once the interval has passed', () => {
    const out = applyPriceWalkUp({
      productId,
      current: 10,
      nextPrice: 10,
      ceiling: 20,
      lastWalkUpAt: new Date(now.getTime() - walkUpIntervalMs(productId) - 1000),
      now,
    });
    expect(out.walked).toBe(true);
    expect(out.nextPrice).toBe(10.3);
  });

  it('does not step over a competitive drop', () => {
    const out = applyPriceWalkUp({
      productId,
      current: 10,
      nextPrice: 9.5,
      ceiling: 20,
      lastWalkUpAt: new Date(now.getTime() - 48 * 3_600_000),
      now,
    });
    expect(out.walked).toBe(false);
    expect(out.nextPrice).toBe(9.5);
  });

  it('does not pass the ceiling', () => {
    const out = applyPriceWalkUp({
      productId,
      current: 19.9,
      nextPrice: 19.9,
      ceiling: 20,
      lastWalkUpAt: new Date(now.getTime() - 48 * 3_600_000),
      now,
    });
    expect(out.nextPrice).toBe(20);
  });
});
