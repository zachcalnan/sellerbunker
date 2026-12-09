import {
  isFbaShipmentAwaitingCheckIn,
  isFbaShipmentDelayed,
  isFbaShipmentSentIntoAmazon,
  resolveFbaShipmentLifecycle,
} from './shipment-status.util';

describe('shipment-status.util', () => {
  it('treats SHIPPED+ as sent-into-Amazon evidence', () => {
    expect(isFbaShipmentSentIntoAmazon('WORKING')).toBe(false);
    expect(isFbaShipmentSentIntoAmazon('READY_TO_SHIP')).toBe(false);
    expect(isFbaShipmentSentIntoAmazon('CANCELLED')).toBe(false);
    expect(isFbaShipmentSentIntoAmazon('SHIPPED')).toBe(true);
    expect(isFbaShipmentSentIntoAmazon('in transit')).toBe(true);
    expect(isFbaShipmentSentIntoAmazon('CLOSED')).toBe(true);
  });

  it('maps inbound lifecycle labels including derived Available', () => {
    expect(
      resolveFbaShipmentLifecycle({
        shipmentStatus: 'DELIVERED',
        unitsSent: 10,
        unitsReceived: 0,
      }).label,
    ).toBe('In transit');

    expect(
      resolveFbaShipmentLifecycle({
        shipmentStatus: 'CHECKED_IN',
      }).label,
    ).toBe('Checked in');

    expect(
      resolveFbaShipmentLifecycle({
        shipmentStatus: 'RECEIVING',
        unitsSent: 10,
        unitsReceived: 4,
        unitsMissing: 6,
      }).label,
    ).toBe('Receiving');

    const closed = resolveFbaShipmentLifecycle({
      shipmentStatus: 'CLOSED',
      unitsSent: 10,
      unitsReceived: 10,
      unitsMissing: 0,
    });
    expect(closed.code).toBe('AVAILABLE');
    expect(closed.label).toBe('Available');
  });

  it('flags in-transit only after two weeks from send with no arrival', () => {
    expect(
      isFbaShipmentDelayed({
        shipmentStatus: 'IN_TRANSIT',
        pickupDate: '2026-09-01T00:00:00.000Z',
        now: new Date('2026-09-16T00:00:00.000Z'),
      }),
    ).toBe(true);

    expect(
      isFbaShipmentDelayed({
        shipmentStatus: 'SHIPPED',
        pickupDate: '2026-09-14T00:00:00.000Z',
        now: new Date('2026-09-16T00:00:00.000Z'),
      }),
    ).toBe(false);

    expect(
      isFbaShipmentDelayed({
        shipmentStatus: 'IN_TRANSIT',
        pickupDate: '2026-09-01T00:00:00.000Z',
        deliveryDate: '2026-09-10T00:00:00.000Z',
        now: new Date('2026-09-20T00:00:00.000Z'),
      }),
    ).toBe(false);
  });

  it('keeps a real delivery', () => {
    expect(
      resolveFbaShipmentLifecycle({
        shipmentStatus: 'DELIVERED',
        unitsReceived: 0,
        deliveryDate: '2026-12-08T10:00:00.000Z',
        now: new Date('2026-12-09T10:00:00.000Z'),
      }).code,
    ).toBe('DELIVERED');
  });

  it('does not call a future delivery window delivered', () => {
    expect(
      resolveFbaShipmentLifecycle({
        shipmentStatus: 'DELIVERED',
        unitsReceived: 0,
        deliveryDate: '2026-12-12T23:59:00.000Z',
        now: new Date('2026-12-09T10:00:00.000Z'),
      }).code,
    ).toBe('IN_TRANSIT');
  });

  it('flags delivered with zero received as awaiting check-in', () => {
    expect(
      isFbaShipmentAwaitingCheckIn({
        shipmentStatus: 'DELIVERED',
        unitsReceived: 0,
      }),
    ).toBe(true);

    expect(
      isFbaShipmentAwaitingCheckIn({
        shipmentStatus: 'DELIVERED',
        unitsReceived: 2,
      }),
    ).toBe(false);

    expect(
      isFbaShipmentAwaitingCheckIn({
        shipmentStatus: 'RECEIVING',
        unitsReceived: 0,
      }),
    ).toBe(false);
  });
});
