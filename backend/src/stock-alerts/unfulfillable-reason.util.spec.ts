import {
  formatUnfulfillableReasons,
  isUnsellableReturnDisposition,
  parseUnfulfillableBreakdown,
} from './unfulfillable-reason.util';

describe('parseUnfulfillableBreakdown', () => {
  it('reads Amazon inventory detail buckets', () => {
    const parsed = parseUnfulfillableBreakdown({
      inventoryDetails: {
        unfulfillableQuantity: {
          customerDamagedQuantity: 2,
          warehouseDamagedQuantity: 1,
          carrierDamagedQuantity: 3,
          defectiveQuantity: 4,
          expiredQuantity: 5,
        },
      },
    });
    expect(parsed.customerDamaged).toBe(2);
    expect(parsed.warehouseDamaged).toBe(1);
    expect(formatUnfulfillableReasons(parsed)).toMatch(/customer damaged 2/);
    expect(formatUnfulfillableReasons(parsed)).toMatch(/expired 5/);
  });
});

describe('isUnsellableReturnDisposition', () => {
  it('accepts damaged/defective returns and ignores sellable', () => {
    expect(isUnsellableReturnDisposition('CUSTOMER_DAMAGED')).toBe(true);
    expect(isUnsellableReturnDisposition('DEFECTIVE')).toBe(true);
    expect(isUnsellableReturnDisposition('SELLABLE')).toBe(false);
  });
});
