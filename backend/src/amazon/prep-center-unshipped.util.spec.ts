import {
  allocatePrepUnshipped,
  daysBetweenIso,
  londonToday,
  parsePrepAddedToShipmentRows,
  parsePrepInboundSheetRows,
  parsePrepSheetDate,
  pickRichestShipmentCopies,
  shipmentsEligibleForPrepAllocation,
} from './prep-center-unshipped.util';

const HEADER = [
  'Date',
  'Order Reference',
  'Courier Tracking Number',
  'Supplier',
  'Amazon Product Name',
  'ASIN',
  'SKU',
  'Quantity',
  'Bundle Of',
  'Notes',
  'Added to SC',
  'Check-in Tracking Numbers',
  'Quantity Received',
  'Date Received',
  'No',
  'Check in (ST / OS / HAZ)',
  'Total Received',
  'Discrepancies',
  'damages',
];

describe('prep-center-unshipped', () => {
  const today = londonToday(new Date('2026-12-01T12:00:00Z'));

  it('parses UK dates and London day count', () => {
    expect(parsePrepSheetDate('13/11/2026')?.iso).toBe('2026-11-13');
    expect(daysBetweenIso('2026-11-13', today)).toBe(18);
    expect(daysBetweenIso('2026-11-25', today)).toBe(6);
  });

  it('keeps checked-in stock that has not gone on a shipment', () => {
    const values = [
      ['BLUE30'],
      [],
      [],
      [],
      [],
      [],
      [],
      HEADER,
      [],
      [
        '10/11/2026',
        'HRJ3NDAEW',
        'T1',
        'Healf',
        'OneSkin OS-01 EYE',
        'B0BX4PX242',
        'JR-W8OR-9WCZ',
        '4',
        '',
        '',
        'TRUE',
        'CHK1',
        '4',
        '13/11/2026',
        'B17',
        'ST',
        '4',
        '',
        '',
      ],
      [
        '20/11/2026',
        'NZ1',
        '',
        'Amazon',
        'NZXT Kraken Elite 240',
        'B0DCFN8Q6G',
        '',
        '1',
        '',
        '',
        '',
        '',
        '1',
        '25/11/2026',
        'A1',
        'OS',
        '1',
        '',
        '',
      ],
    ];
    const rows = parsePrepInboundSheetRows(values);
    const result = allocatePrepUnshipped({ rows, shipments: [], today });
    const eye = result.unshipped.find((r) => r.asin === 'B0BX4PX242');
    const nzxt = result.unshipped.find((r) => r.asin === 'B0DCFN8Q6G');
    expect(eye).toMatchObject({
      sku: 'JR-W8OR-9WCZ',
      orderReference: 'HRJ3NDAEW',
      qtyUnshipped: 4,
      daysAtPrep: 18,
      location: 'B17',
    });
    expect(nzxt?.qtyUnshipped).toBe(1);
    expect(nzxt?.daysAtPrep).toBe(6);
    const eyeLot = result.lots.find((r) => r.asin === 'B0BX4PX242');
    expect(eyeLot).toMatchObject({ stage: 'at_prep', qtyReceived: 4, qtyExpected: 4, qtyOnShipments: 0 });
  });

  it('marks inbound-only rows as not arrived and fully shipped rows as closed', () => {
    const values = [
      HEADER,
      ['10/11/2026', 'WAIT', '', 'S', 'Eye', 'B0BX4PX242', 'JR-W8OR-9WCZ', '4', '', '', '', '', '', '', '', '', '', '', ''],
      ['1/11/2026', 'DONE', '', 'S', 'Widget', 'B000000001', 'SKU1', '3', '', '', '', '', '3', '10/11/2026', 'B1', 'ST', '3', '', ''],
    ];
    const rows = parsePrepInboundSheetRows(values);
    const result = allocatePrepUnshipped({
      rows,
      today,
      shipments: [
        {
          shipmentId: 'FBA1',
          status: 'CLOSED',
          createdAt: new Date('2026-11-20T12:00:00Z'),
          unitsReceived: 3,
          asin: 'B000000001',
          sku: 'SKU1',
          quantityShipped: 3,
          quantityReceived: 3,
        },
      ],
    });
    expect(result.lots.find((r) => r.orderReference === 'WAIT')).toMatchObject({
      stage: 'not_arrived',
      qtyReceived: 0,
      qtyExpected: 4,
      qtyOnShipments: 0,
      daysAtPrep: 21,
    });
    expect(result.lots.find((r) => r.orderReference === 'DONE')).toMatchObject({
      stage: 'closed',
      qtyReceived: 3,
      qtyOnShipments: 3,
      qtyUnshipped: 0,
    });
    expect(result.unshipped.find((r) => r.orderReference === 'DONE')).toBeUndefined();
  });

  it('allocates FIFO only to shipments created on or after receipt, and skips cancelled plus closed zero twins', () => {
    const values = [
      HEADER,
      [
        '1/11/2026',
        'O1',
        '',
        'S',
        'Widget',
        'B000000001',
        'SKU1',
        '5',
        '',
        '',
        '',
        '',
        '5',
        '10/11/2026',
        'B1',
        'ST',
        '5',
        '',
        '',
      ],
      [
        '1/11/2026',
        'NOID',
        '',
        'S',
        'Mystery',
        '',
        '',
        '2',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        'short',
        '',
      ],
    ];
    const rows = parsePrepInboundSheetRows(values);
    const created = (iso: string) => new Date(`${iso}T12:00:00Z`);
    const shipments = shipmentsEligibleForPrepAllocation([
      {
        shipmentId: 'CANCELLED1',
        status: 'CANCELLED',
        createdAt: created('2026-11-12'),
        unitsReceived: 0,
        asin: 'B000000001',
        sku: 'SKU1',
        quantityShipped: 5,
        quantityReceived: 0,
      },
      {
        shipmentId: 'TWIN0',
        status: 'CLOSED',
        createdAt: created('2026-11-15'),
        unitsReceived: 0,
        asin: 'B000000001',
        sku: 'SKU1',
        quantityShipped: 5,
        quantityReceived: 0,
      },
      {
        shipmentId: 'REAL',
        status: 'SHIPPED',
        createdAt: created('2026-11-15'),
        unitsReceived: 0,
        asin: 'B000000001',
        sku: 'SKU1',
        quantityShipped: 3,
        quantityReceived: 0,
      },
      {
        shipmentId: 'TOOEARLY',
        status: 'CLOSED',
        createdAt: created('2026-11-01'),
        unitsReceived: 2,
        asin: 'B000000001',
        sku: 'SKU1',
        quantityShipped: 2,
        quantityReceived: 2,
      },
    ]);
    expect(shipments.map((s) => s.shipmentId).sort()).toEqual(['REAL', 'TOOEARLY']);
    const result = allocatePrepUnshipped({ rows, shipments, today, includeNotCheckedIn: false });
    expect(result.unshipped[0]).toMatchObject({
      qtyReceived: 5,
      qtyOnShipments: 3,
      qtyUnshipped: 2,
      matchedShipmentIds: ['REAL'],
    });
    expect(result.unresolved).toHaveLength(1);
    expect(result.unresolved[0].reason).toBe('No ASIN or SKU');
  });

  it('treats billing-sheet shipment rows as added to shipment until Amazon shows the FBA shipment', () => {
    const inbound = [
      HEADER,
      [
        '1/11/2026',
        'HRJ3NDAEW',
        '',
        'Healf',
        'OneSkin OS-01 EYE',
        'B0BX4PX242',
        'JR-W8OR-9WCZ',
        '4',
        '',
        '',
        '',
        '',
        '4',
        '13/11/2026',
        'B17',
        'ST',
        '4',
        '',
        '',
      ],
    ];
    const billing = [
      [],
      [],
      [],
      [],
      [],
      ['', 'Date', 'Shipment ID', 'Product', 'ASIN', 'SKU', 'Q'],
      [],
      [],
      ['', '02/12/2026', 'FBA15N0NZR2C', 'OneSkin OS-01 EYE', 'B0BX4PX242', 'JR-W8OR-9WCZ', '4'],
      ['', '', '', 'Continued item', 'B0OTHER', '', '1'],
    ];
    const added = parsePrepAddedToShipmentRows(billing);
    expect(added.map((l) => l.shipmentId)).toEqual(['FBA15N0NZR2C', 'FBA15N0NZR2C']);
    const result = allocatePrepUnshipped({
      rows: parsePrepInboundSheetRows(inbound),
      shipments: [],
      addedToShipment: added,
      today,
    });
    expect(result.lots.find((r) => r.asin === 'B0BX4PX242')).toMatchObject({
      stage: 'added_to_shipment',
      qtyAddedToShipment: 4,
      qtyOnShipments: 0,
    });
  });

  it('collapses the same shipment id stored on two org users', () => {
    const picked = pickRichestShipmentCopies([
      { shipmentId: 'FBA1', lineCount: 0, unitsSent: 0, updatedAtMs: 9 },
      { shipmentId: 'FBA1', lineCount: 2, unitsSent: 4, updatedAtMs: 1 },
    ]);
    expect(picked).toHaveLength(1);
    expect(picked[0].lineCount).toBe(2);
  });
});
