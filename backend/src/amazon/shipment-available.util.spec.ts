import {
  allocateReachedAvailableByLine,
  calendarDaysBetween,
  firstDateAllShipmentUnitsAvailable,
  unitsReachedAvailable,
  unitsWaitingToBecomeAvailable,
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

describe('firstDateAllShipmentUnitsAvailable', () => {
  const shipment = {
    shipmentKey: 'ship',
    startMs: Date.parse('2026-12-16T13:09:47.000Z'),
    lines: [{ lineId: 'line', sku: 'SKU', sent: 6, received: 6 }],
  };

  it('returns the first day every sent unit had become available', () => {
    const day = firstDateAllShipmentUnitsAvailable({
      shipmentKey: 'ship',
      sent: 6,
      shipments: [shipment],
      availabilityBySku: new Map([
        [
          'SKU',
          [
            { day: new Date('2026-12-16T00:00:00.000Z'), availableQty: 1 },
            { day: new Date('2026-12-18T00:00:00.000Z'), availableQty: 6 },
          ],
        ],
      ]),
      sales: [],
      currentAvailableBySku: new Map([['SKU', 6]]),
      today: new Date('2026-12-20T12:00:00.000Z'),
    });
    expect(day?.toISOString()).toBe('2026-12-18T00:00:00.000Z');
    expect(
      calendarDaysBetween(
        new Date('2026-12-15T00:00:00.000Z'),
        day!,
      ),
    ).toBe(3);
  });

  it('counts units that became available and then sold', () => {
    const day = firstDateAllShipmentUnitsAvailable({
      shipmentKey: 'ship',
      sent: 6,
      shipments: [shipment],
      availabilityBySku: new Map([
        ['SKU', [{ day: new Date('2026-12-17T00:00:00.000Z'), availableQty: 2 }]],
      ]),
      sales: [
        { sku: 'SKU', orderDate: new Date('2026-12-17T15:00:00.000Z'), quantity: 4 },
      ],
      currentAvailableBySku: new Map([['SKU', 2]]),
      today: new Date('2026-12-20T12:00:00.000Z'),
    });
    expect(day?.toISOString()).toBe('2026-12-17T00:00:00.000Z');
  });

  it('stays empty until every sent unit has become available', () => {
    expect(
      firstDateAllShipmentUnitsAvailable({
        shipmentKey: 'ship',
        sent: 6,
        shipments: [shipment],
        availabilityBySku: new Map([
          ['SKU', [{ day: new Date('2026-12-18T00:00:00.000Z'), availableQty: 1 }]],
        ]),
        sales: [],
        currentAvailableBySku: new Map([['SKU', 1]]),
        today: new Date('2026-12-20T12:00:00.000Z'),
      }),
    ).toBeNull();
  });
});

describe('unitsWaitingToBecomeAvailable', () => {
  it('ignores closed shipments even when availability was never credited', () => {
    expect(
      unitsWaitingToBecomeAvailable({
        status: 'CLOSED',
        sent: 10,
        received: 10,
        reachedAvailable: 0,
      }),
    ).toBe(0);
    expect(
      unitsWaitingToBecomeAvailable({
        status: 'AVAILABLE',
        sent: 10,
        received: 10,
        reachedAvailable: 0,
      }),
    ).toBe(0);
  });

  it('counts only received units that are not sellable yet on an open shipment', () => {
    expect(
      unitsWaitingToBecomeAvailable({
        status: 'CHECKED_IN',
        sent: 33,
        received: 33,
        reachedAvailable: 0,
      }),
    ).toBe(33);
    expect(
      unitsWaitingToBecomeAvailable({
        status: 'RECEIVING',
        sent: 10,
        received: 7,
        reachedAvailable: 2,
      }),
    ).toBe(5);
  });

  it('does not count units still in transit or already available', () => {
    expect(
      unitsWaitingToBecomeAvailable({
        status: 'IN_TRANSIT',
        sent: 2,
        received: 0,
        reachedAvailable: 0,
      }),
    ).toBe(0);
    expect(
      unitsWaitingToBecomeAvailable({
        status: 'RECEIVING',
        sent: 56,
        received: 56,
        reachedAvailable: 56,
      }),
    ).toBe(0);
  });
});
