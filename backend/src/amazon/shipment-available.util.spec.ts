import {
  allocateReachedAvailableByLine,
  unitsReachedAvailable,
} from './shipment-available.util';

describe('unitsReachedAvailable', () => {
  it('counts units that are available now', () => {
    expect(
      unitsReachedAvailable({
        sent: 10,
        priorAvailable: 0,
        currentAvailable: 3,
        soldSince: 0,
      }),
    ).toBe(3);
  });

  it('includes units that became available and then sold', () => {
    expect(
      unitsReachedAvailable({
        sent: 10,
        priorAvailable: 0,
        currentAvailable: 3,
        soldSince: 7,
      }),
    ).toBe(10);
  });

  it('ignores stock that was already available before the shipment', () => {
    expect(
      unitsReachedAvailable({
        sent: 10,
        priorAvailable: 5,
        currentAvailable: 8,
        soldSince: 0,
      }),
    ).toBe(3);
  });
});

describe('allocateReachedAvailableByLine', () => {
  it('caps a shipment at the units it checked in', () => {
    const allocated = allocateReachedAvailableByLine({
      shipments: [
        {
          shipmentKey: 'short',
          startMs: 1,
          lines: [{ lineId: 'a', sku: 'SKU', sent: 10, received: 8 }],
        },
      ],
      gainedForSkuSince: () => 10,
    });
    expect(allocated.get('a')).toBe(8);
  });

  it('keeps later inbound stock off an earlier shipment that checked in nothing', () => {
    const allocated = allocateReachedAvailableByLine({
      shipments: [
        {
          shipmentKey: 'early',
          startMs: 1,
          lines: [{ lineId: 'early-line', sku: 'SKU', sent: 10, received: 0 }],
        },
        {
          shipmentKey: 'later',
          startMs: 2,
          lines: [{ lineId: 'later-line', sku: 'SKU', sent: 40, received: 40 }],
        },
      ],
      gainedForSkuSince: (_sku, startMs) => (startMs === 1 ? 20 : 20),
    });
    expect(allocated.get('early-line')).toBe(0);
    expect(allocated.get('later-line')).toBe(20);
  });

  it('lets an earlier shipment keep units that became available before the next inbound', () => {
    const allocated = allocateReachedAvailableByLine({
      shipments: [
        {
          shipmentKey: 'early',
          startMs: 1,
          lines: [{ lineId: 'early-line', sku: 'SKU', sent: 10, received: 10 }],
        },
        {
          shipmentKey: 'later',
          startMs: 2,
          lines: [{ lineId: 'later-line', sku: 'SKU', sent: 40, received: 40 }],
        },
      ],
      gainedForSkuSince: (_sku, startMs) => (startMs === 1 ? 30 : 20),
    });
    expect(allocated.get('early-line')).toBe(10);
    expect(allocated.get('later-line')).toBe(20);
  });
});
