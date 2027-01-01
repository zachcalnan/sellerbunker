import {
  ordersQueryBeforeDate,
  ordersQueryBeforeLagMs,
  SP_API_ORDERS_FULL_BEFORE_LAG_MS,
  SP_API_ORDERS_HOT_BEFORE_LAG_MS,
} from './orders-sync-window.util';

describe('ordersQueryBeforeLagMs', () => {
  it('keeps hot-sync CreatedBefore at least 3 minutes behind now', () => {
    expect(SP_API_ORDERS_HOT_BEFORE_LAG_MS).toBeGreaterThanOrEqual(3 * 60 * 1000);
    expect(ordersQueryBeforeLagMs(true)).toBe(SP_API_ORDERS_HOT_BEFORE_LAG_MS);
  });

  it('keeps full sync 5 minutes behind now', () => {
    expect(ordersQueryBeforeLagMs(false)).toBe(SP_API_ORDERS_FULL_BEFORE_LAG_MS);
  });

  it('returns a Date that Amazon will accept as CreatedBefore', () => {
    const now = Date.parse('2027-01-01T17:12:43Z');
    const before = ordersQueryBeforeDate(now, true);
    expect(now - before.getTime()).toBeGreaterThanOrEqual(2 * 60 * 1000);
    expect(before.toISOString()).toBe('2027-01-01T17:09:43.000Z');
  });
});
