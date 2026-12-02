import {
  buildSheetPurchasedAndArrivedByAsin,
  findPurchaseSheetFinalColumnIndex,
  findPurchaseSheetHomePrepColumnIndex,
  findPurchaseSheetToAmazonColumnIndex,
  isPurchaseSheetDeliveredYes,
  isPurchaseSheetFinalComplete,
  isPurchaseSheetFinalReturned,
  isPurchaseSheetHomePrepSent,
  isPurchaseSheetInTransit,
  matchUnitCostFromPurchaseSheet,
  parseBlue30ArrivedRows,
  parsePurchaseSheetStageRows,
  planDeliveredYesUpdatesFromBlue30,
  planFinalCompleteUpdatesFromSold,
  planFinalReturnedUpdatesFromReturns,
  planFinalStatusFormatUpdates,
  planFinalStatusFormatUpdatesFromValues,
  planSentStatusFormatUpdatesFromValues,
  planHomePrepDestinationClearFormatsFromValues,
  planToAmazonSentCaseNormalizeUpdates,
  planHomePrepSentUpdatesFromAmazonHeld,
  planHomePrepSentUpdatesFromShipments,
  planHomePrepSentUpdatesFromSalesBalance,
  planHomePrepSentUpdatesFromFinalSoldValues,
  planHomePrepDestinationRestoreFromMistakenSent,
  SALES_BALANCE_MIN_PURCHASE_AGE_DAYS,
  PURCHASE_SHEET_COMPLETE_BG,
  PURCHASE_SHEET_COMPLETE_FG,
  PURCHASE_SHEET_COMPLETE_VALUE,
  PURCHASE_SHEET_RETURNED_BG,
  PURCHASE_SHEET_RETURNED_FG,
  PURCHASE_SHEET_RETURNED_VALUE,
  resolvePurchaseSheetFinalStatusFormat,
  resolvePurchaseSheetSentStatusFormat,
  sheetUnitCostToCogs,
  mergeStageSalePriceForAsin,
  stageUnitProfit,
  sumSheetAwareStockCostPipeline,
  toStageSalePrice,
} from './stock-cost-sheet.util';

describe('stock-cost-sheet.util', () => {
  it('detects Delivered Yes vs in-transit', () => {
    expect(isPurchaseSheetDeliveredYes('Yes')).toBe(true);
    expect(isPurchaseSheetDeliveredYes('yes')).toBe(true);
    expect(isPurchaseSheetDeliveredYes('Y')).toBe(true);
    expect(isPurchaseSheetInTransit('No')).toBe(true);
    expect(isPurchaseSheetInTransit('')).toBe(true);
    expect(isPurchaseSheetInTransit('No')).toBe(true);
    expect(isPurchaseSheetInTransit('Yes')).toBe(false);
  });

  it('treats sheet £/Unit as COGS at VAT 0', () => {
    expect(sheetUnitCostToCogs(12.5)).toBe(12.5);
  });

  it('detects Home/Prep sent', () => {
    expect(isPurchaseSheetHomePrepSent('sent')).toBe(true);
    expect(isPurchaseSheetHomePrepSent('SENT')).toBe(true);
    expect(isPurchaseSheetHomePrepSent('sent to amazon')).toBe(true);
    expect(isPurchaseSheetHomePrepSent('HOME')).toBe(false);
    expect(isPurchaseSheetHomePrepSent('PREP CENTER')).toBe(false);
  });

  it('detects Final Complete vs protected', () => {
    expect(isPurchaseSheetFinalComplete('Complete')).toBe(true);
    expect(isPurchaseSheetFinalComplete('complete')).toBe(true);
    expect(isPurchaseSheetFinalComplete('COMPLETE')).toBe(true);
    expect(isPurchaseSheetFinalComplete('Returned')).toBe(false);
    expect(isPurchaseSheetFinalComplete('')).toBe(false);
    expect(PURCHASE_SHEET_COMPLETE_VALUE).toBe('Complete');
    expect(PURCHASE_SHEET_RETURNED_VALUE).toBe('Returned');
  });

  it('detects Final Returned wording', () => {
    expect(isPurchaseSheetFinalReturned('Returned')).toBe(true);
    expect(isPurchaseSheetFinalReturned('returned')).toBe(true);
    expect(isPurchaseSheetFinalReturned('Pending Return')).toBe(true);
    expect(isPurchaseSheetFinalReturned('Refunded')).toBe(true);
    expect(isPurchaseSheetFinalReturned('Complete')).toBe(false);
    expect(isPurchaseSheetFinalReturned('Ebay')).toBe(false);
  });

  it('maps Final status to green Complete / red Returned colors', () => {
    expect(resolvePurchaseSheetFinalStatusFormat('Complete')).toEqual({
      status: 'Complete',
      backgroundColor: PURCHASE_SHEET_COMPLETE_BG,
      foregroundColor: PURCHASE_SHEET_COMPLETE_FG,
    });
    expect(resolvePurchaseSheetFinalStatusFormat('Returned')).toEqual({
      status: 'Returned',
      backgroundColor: PURCHASE_SHEET_RETURNED_BG,
      foregroundColor: PURCHASE_SHEET_RETURNED_FG,
    });
    expect(resolvePurchaseSheetFinalStatusFormat('')).toBeNull();
    expect(resolvePurchaseSheetFinalStatusFormat('Ebay')).toBeNull();
    // Excel-like greens / reds
    expect(PURCHASE_SHEET_COMPLETE_BG).toEqual({
      red: 198 / 255,
      green: 239 / 255,
      blue: 206 / 255,
    });
    expect(PURCHASE_SHEET_RETURNED_BG).toEqual({
      red: 1,
      green: 199 / 255,
      blue: 206 / 255,
    });
  });

  it('maps Home/Prep sent to the same Excel Complete green', () => {
    expect(resolvePurchaseSheetSentStatusFormat('sent')).toEqual({
      backgroundColor: PURCHASE_SHEET_COMPLETE_BG,
      foregroundColor: PURCHASE_SHEET_COMPLETE_FG,
    });
    expect(resolvePurchaseSheetSentStatusFormat('SENT')).toEqual({
      backgroundColor: PURCHASE_SHEET_COMPLETE_BG,
      foregroundColor: PURCHASE_SHEET_COMPLETE_FG,
    });
    expect(resolvePurchaseSheetSentStatusFormat('HOME')).toBeNull();
    expect(resolvePurchaseSheetSentStatusFormat('')).toBeNull();
  });

  it('plans sent green formats for To Amazon only (not Home/Prep)', () => {
    const values = [
      ['ASIN', 'Home/Prep', 'To Amazon', 'Final'],
      ['B0A', 'PREP CENTER', 'sent', 'Complete'],
      ['B0B', 'HOME', '', ''],
      ['B0C', 'sent', 'HOME', ''], // mistaken Home/Prep=sent must not be greened
    ];
    const updates = planSentStatusFormatUpdatesFromValues({
      values,
      toAmazonColIndex0: 2,
    });
    expect(updates).toEqual([
      {
        sheetRow: 2,
        colIndex0: 2,
        backgroundColor: PURCHASE_SHEET_COMPLETE_BG,
        foregroundColor: PURCHASE_SHEET_COMPLETE_FG,
      },
    ]);
  });

  it('plans Home/Prep destination format clears for HOME / PREP CENTER only', () => {
    const values = [
      ['ASIN', 'Home/Prep', 'To Amazon'],
      ['B0A', 'PREP CENTER', 'sent'],
      ['B0B', 'HOME', ''],
      ['B0C', 'sent', ''], // mistaken — do not clear as destination
      ['B0D', '', 'sent'],
    ];
    expect(
      planHomePrepDestinationClearFormatsFromValues({
        values,
        homePrepColIndex0: 1,
      }),
    ).toEqual([
      { sheetRow: 2, homePrepColIndex0: 1 },
      { sheetRow: 3, homePrepColIndex0: 1 },
    ]);
  });

  it('plans To Amazon Sent/SENT → exact sent normalize', () => {
    const values = [
      ['ASIN', 'To Amazon'],
      ['B0A', 'SENT'],
      ['B0B', 'Sent'],
      ['B0C', 'sent'],
      ['B0D', 'sent to amazon'],
      ['B0E', 'HOME'],
    ];
    expect(
      planToAmazonSentCaseNormalizeUpdates({
        values,
        toAmazonColIndex0: 1,
      }),
    ).toEqual([
      { sheetRow: 2, toAmazonColIndex0: 1, fromValue: 'SENT' },
      { sheetRow: 3, toAmazonColIndex0: 1, fromValue: 'Sent' },
      { sheetRow: 5, toAmazonColIndex0: 1, fromValue: 'sent to amazon' },
    ]);
  });

  it('finds Home/Prep and separate To Amazon columns', () => {
    expect(
      findPurchaseSheetHomePrepColumnIndex([
        'Date',
        'ASIN',
        'Home/Prep',
        'Final',
      ]),
    ).toBe(2);
    // To Amazon alone is NOT Home/Prep
    expect(
      findPurchaseSheetHomePrepColumnIndex(['Date', 'ASIN', 'To Amazon', 'Final']),
    ).toBe(-1);
    expect(
      findPurchaseSheetToAmazonColumnIndex(
        ['Date', 'ASIN', 'Home/Prep', 'To Amazon', 'Final'],
        2,
      ),
    ).toBe(3);
    expect(
      findPurchaseSheetToAmazonColumnIndex(
        ['Date', 'ASIN', 'Home/Prep', 'Final'],
        2,
      ),
    ).toBe(-1);
    expect(
      findPurchaseSheetToAmazonColumnIndex(
        ['Date', 'ASIN', 'To Amazon', 'Final'],
        -1,
      ),
    ).toBe(2);
  });

  it('plans To Amazon=sent from Final Complete/Returned (sold ⇒ sent)', () => {
    const updates = planHomePrepSentUpdatesFromFinalSoldValues({
      toAmazonColIndex0: 2,
      finalColIndex0: 3,
      values: [
        ['ASIN', 'Home/Prep', 'To Amazon', 'Final'],
        ['B0A', 'HOME', '', 'Complete'],
        ['B0B', 'PREP CENTER', '', 'complete'],
        ['B0C', 'PREP CENTER', 'sent', 'Complete'], // already sent
        ['B0D', 'HOME', '', 'Returned'],
        ['B0E', 'HOME', '', ''], // not sold
        ['B0F', 'HOME', '', 'Ebay'],
        ['', 'HOME', '', 'COMPLETE'], // still flip — raw scan
      ],
    });
    expect(updates.map((u) => u.sheetRow)).toEqual([2, 3, 5, 8]);
    expect(updates.every((u) => u.toAmazonColIndex0 === 2)).toBe(true);
  });

  it('Final→sent planning is idempotent when To Amazon already sent', () => {
    const updates = planHomePrepSentUpdatesFromFinalSoldValues({
      toAmazonColIndex0: 0,
      finalColIndex0: 1,
      values: [
        ['To Amazon', 'Final'],
        ['sent', 'Complete'],
        ['SENT', 'Returned'],
        ['sent to amazon', 'complete'],
      ],
    });
    expect(updates).toEqual([]);
  });

  it('restores mistaken Home/Prep=sent using Blue30 → PREP CENTER else HOME', () => {
    const values = [
      ['ASIN', 'Order Num', 'Home/Prep', 'To Amazon'],
      ['B0A', 'O1', 'sent', ''],
      ['B0B', 'O2', 'sent', 'sent'],
      ['B0C', 'O3', 'HOME', ''],
      ['B0D', 'O4', 'sent', ''],
    ];
    const { restoreUpdates, migrateSentUpdates } =
      planHomePrepDestinationRestoreFromMistakenSent({
        values,
        homePrepColIndex0: 2,
        toAmazonColIndex0: 3,
        blue30Arrived: [
          {
            asin: 'B0A',
            sku: null,
            qtyReceived: 2,
            qtyOrdered: 2,
            orderRef: 'O1',
            sheetRow: 2,
          },
        ],
      });
    expect(
      restoreUpdates.map((u) => [u.sheetRow, u.destination, u.match]),
    ).toEqual([
      [2, 'PREP CENTER', 'blue30_order'],
      [3, 'HOME', 'default_home'],
      [5, 'HOME', 'default_home'],
    ]);
    expect(
      migrateSentUpdates.map((u) => u.sheetRow).sort((a, b) => a - b),
    ).toEqual([2, 5]);
    expect(migrateSentUpdates.find((u) => u.sheetRow === 3)).toBeUndefined();
  });

  it('finds Final column by name or after Home/Prep', () => {
    expect(
      findPurchaseSheetFinalColumnIndex([
        'Date',
        'ASIN',
        'Home/Prep',
        'Delivered ',
        'Final',
      ]),
    ).toBe(4);
    expect(
      findPurchaseSheetFinalColumnIndex([
        'Date',
        'ASIN',
        '£/Unit',
        'Home/Prep',
        'Delivered ',
      ]),
    ).toBe(-1); // next after Home/Prep is Delivered — do not invent
    expect(
      findPurchaseSheetFinalColumnIndex([
        'Date',
        'ASIN',
        'Home/Prep',
        '',
        'Notes',
      ]),
    ).toBe(3); // blank header immediately after Home/Prep
  });

  it('parses CURRENT ORDERS into in-transit vs delivered', () => {
    const values = [
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Home/Prep',
        'Delivered ',
        'Final',
      ],
      ['1/11/2026', 'B0AAA', 'ORD1', '4', '£10.00', 'PREP CENTER', 'No', ''],
      ['2/11/2026', 'B0BBB', 'ORD2', '2', '£5.00', 'HOME', 'Yes', ''],
      ['3/11/2026', 'B0CCC', 'ORD3', '1', '£8.00', 'HOME', '', ''],
      ['4/11/2026', 'B0DDD', 'ORD4', '3', '£9.00', 'sent', 'Yes', 'Complete'],
    ];
    const { inTransit, delivered, errors } = parsePurchaseSheetStageRows(values);
    expect(errors).toEqual([]);
    expect(inTransit.map((r) => r.asin)).toEqual(['B0AAA', 'B0CCC']);
    expect(delivered.map((r) => r.asin)).toEqual(['B0BBB', 'B0DDD']);
    expect(inTransit[0].unitCost).toBe(10);
    expect(delivered[0].homePrep).toBe('HOME');
    expect(delivered[0].toAmazonSent).toBe(false);
    // Legacy mistaken Home/Prep=sent → destination cleared, sent flag set
    expect(delivered[1].homePrep).toBe('');
    expect(delivered[1].toAmazonSent).toBe(true);
    expect(delivered[1].finalComplete).toBe(true);
    expect(delivered[0].finalComplete).toBe(false);
  });

  it('parses Blue30 Quantity Received as arrived', () => {
    const values = [
      ['BLUE | 30'],
      [
        'Date',
        'Order Reference',
        'Supplier',
        'Amazon Product Name',
        'ASIN',
        'SKU',
        'Quantity',
        'Notes',
        'Added to SC',
        'Check-in Tracking Numbers',
        'Quantity Received',
      ],
      [
        '1/11/2026',
        '#R1',
        'Healf',
        'A',
        'B0AAA',
        'SKU-A',
        '10',
        '',
        '',
        '',
        '6',
      ],
      [
        '2/11/2026',
        '#R2',
        'Healf',
        'B',
        'B0BBB',
        '',
        '4',
        '',
        '',
        '',
        '',
      ],
    ];
    const { arrived, errors } = parseBlue30ArrivedRows(values);
    expect(errors).toEqual([]);
    expect(arrived).toHaveLength(1);
    expect(arrived[0]).toMatchObject({
      asin: 'B0AAA',
      qtyReceived: 6,
      orderRef: '#R1',
      sku: 'SKU-A',
    });
  });

  it('matches purchase-sheet unit cost by order ref then latest ASIN', () => {
    const lines = parsePurchaseSheetStageRows([
      ['Date', 'ASIN', 'Order Num', 'Units', '£/Unit', 'Delivered '],
      ['1/10/2026', 'B0AAA', 'ORD1', '2', '£10', 'No'],
      ['1/11/2026', 'B0AAA', 'ORD2', '2', '£12', 'No'],
    ]).inTransit;
    expect(matchUnitCostFromPurchaseSheet('B0AAA', 'ORD1', lines)).toBe(10);
    expect(matchUnitCostFromPurchaseSheet('B0AAA', '', lines)).toBe(12);
  });

  it('plans Delivered=Yes from Blue30 by Order Ref+ASIN; blank-ref ASIN FIFO', () => {
    const purchase = parsePurchaseSheetStageRows([
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Delivered ',
      ],
      ['1/11/2026', 'B0BOTH', 'O3', '4', '£8', 'No'],
      ['1/11/2026', 'B0OPEN', 'O1', '5', '£4', 'No'],
      ['2/11/2026', 'B0ASIN', 'O9', '3', '£2', 'No'],
      ['3/11/2026', 'B0ASIN', 'O10', '7', '£2', 'No'],
      ['1/11/2026', 'B0DONE', 'O2', '2', '£6', 'Yes'],
    ]);

    const updates = planDeliveredYesUpdatesFromBlue30({
      purchaseInTransit: purchase.inTransit,
      deliveredColIndex0: 5,
      blue30Arrived: [
        {
          asin: 'B0BOTH',
          sku: null,
          qtyReceived: 2,
          qtyOrdered: 4,
          orderRef: 'O3',
          sheetRow: 2,
        },
        {
          asin: 'B0ASIN',
          sku: null,
          qtyReceived: 3,
          qtyOrdered: 10,
          orderRef: '', // blank → ASIN FIFO allowed
          sheetRow: 3,
        },
        {
          asin: 'B0DONE',
          sku: null,
          qtyReceived: 2,
          qtyOrdered: 2,
          orderRef: 'O2',
          sheetRow: 4,
        },
      ],
    });

    // Order+ASIN match flips O3; blank-ref ASIN FIFO covers oldest B0ASIN;
    // already-delivered B0DONE is not in inTransit so never planned.
    expect(updates.map((u) => u.sheetRow).sort((a, b) => a - b)).toEqual([
      2, // B0BOTH O3
      4, // B0ASIN O9 (sheet row 4 in 1-based: header=1, rows 2..6 → O9 is row 4)
    ]);
    expect(updates.find((u) => u.asin === 'B0BOTH')?.match).toBe('order_asin');
    expect(updates.find((u) => u.asin === 'B0ASIN')?.match).toBe('asin');
    expect(updates.every((u) => u.deliveredColIndex0 === 5)).toBe(true);
  });

  it('does not ASIN-FIFO steal when Blue30 Order Ref is present but purchase already Delivered', () => {
    // Otamatone-style: Blue30 still shows received for older order refs; newer
    // open purchase rows of the same ASIN must stay undelivered.
    const purchase = parsePurchaseSheetStageRows([
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Delivered ',
      ],
      ['1/10/2026', 'B07RM5DCFR', '202646.7273', '10', '£24.90', 'Yes'],
      ['19/11/2026', 'B07RM5DCFR', 'not sure yet', '10', '£20.90', 'No'],
      ['23/11/2026', 'B07RM5DCFR', '202648.1659', '10', '£20.90', 'No'],
      ['23/11/2026', 'B07RM5DCFR', '202648.1662', '10', '£20.90', 'No'],
      ['23/11/2026', 'B07RM5DCFR', '202648.1664', '10', '£20.90', 'No'],
      ['23/11/2026', 'B07RM5DCFR', '202648.166880', '10', '£20.90', 'No'],
    ]);

    const updates = planDeliveredYesUpdatesFromBlue30({
      purchaseInTransit: purchase.inTransit,
      deliveredColIndex0: 5,
      blue30Arrived: [
        {
          asin: 'B07RM5DCFR',
          sku: null,
          qtyReceived: 10,
          qtyOrdered: 10,
          orderRef: '202646.727337', // already Delivered on purchase (loose match)
          sheetRow: 22,
        },
        {
          asin: 'B07RM5DCFR',
          sku: null,
          qtyReceived: 10,
          qtyOrdered: 10,
          orderRef: '428803',
          sheetRow: 10,
        },
      ],
    });

    expect(updates).toEqual([]);
  });

  it('matches truncated Order Refs loosely for Delivered sync', () => {
    const purchase = parsePurchaseSheetStageRows([
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Delivered ',
      ],
      ['23/11/2026', 'B07RM5DCFR', '202648.1659', '10', '£20.90', 'No'],
    ]);

    const updates = planDeliveredYesUpdatesFromBlue30({
      purchaseInTransit: purchase.inTransit,
      deliveredColIndex0: 5,
      blue30Arrived: [
        {
          asin: 'B07RM5DCFR',
          sku: null,
          qtyReceived: 10,
          qtyOrdered: 10,
          orderRef: '202648.165896',
          sheetRow: 48,
        },
      ],
    });

    expect(updates).toHaveLength(1);
    expect(updates[0].sheetRow).toBe(2);
    expect(updates[0].match).toBe('order_asin');
  });

  it('does not ASIN-FIFO when Blue30 Order Ref is unknown/unmatched', () => {
    const purchase = parsePurchaseSheetStageRows([
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Delivered ',
      ],
      ['2/11/2026', 'B0ASIN', 'O9', '3', '£2', 'No'],
      ['3/11/2026', 'B0ASIN', 'O10', '7', '£2', 'No'],
    ]);

    const updates = planDeliveredYesUpdatesFromBlue30({
      purchaseInTransit: purchase.inTransit,
      deliveredColIndex0: 5,
      blue30Arrived: [
        {
          asin: 'B0ASIN',
          sku: null,
          qtyReceived: 3,
          qtyOrdered: 10,
          orderRef: 'UNKNOWN',
          sheetRow: 3,
        },
      ],
    });
    expect(updates).toEqual([]);
  });

  it('is idempotent: already Delivered rows are not re-planned', () => {
    const updates = planDeliveredYesUpdatesFromBlue30({
      purchaseInTransit: [],
      deliveredColIndex0: 5,
      blue30Arrived: [
        {
          asin: 'B0X',
          sku: null,
          qtyReceived: 10,
          qtyOrdered: 10,
          orderRef: 'O1',
          sheetRow: 2,
        },
      ],
    });
    expect(updates).toEqual([]);
  });

  it('plans Home/Prep=sent from FBA shipment FIFO; skips already-sent', () => {
    const purchase = parsePurchaseSheetStageRows([
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Home/Prep',
        'Delivered ',
      ],
      ['1/11/2026', 'B0A', 'O1', '4', '£5', 'PREP CENTER', 'Yes'],
      ['2/11/2026', 'B0A', 'O2', '6', '£5', 'HOME', 'Yes'],
      ['3/11/2026', 'B0A', 'O3', '2', '£5', 'sent', 'Yes'],
      ['1/11/2026', 'B0B', 'O4', '3', '£2', 'HOME', 'Yes'],
      ['1/11/2026', 'B0C', 'O5', '5', '£1', 'HOME', 'No'],
    ]);

    const updates = planHomePrepSentUpdatesFromShipments({
      purchaseDelivered: purchase.delivered,
      toAmazonColIndex0: 5,
      shippedByAsin: new Map([
        // 5 shipped − 2 already-sent (O3 via legacy Home/Prep=sent) = 3 left → O1
        ['B0A', 5],
        ['B0B', 0],
        ['B0C', 99], // not delivered — ignored
      ]),
    });

    expect(updates.map((u) => u.sheetRow).sort((a, b) => a - b)).toEqual([
      2, // O1 PREP CENTER
    ]);
    expect(updates.every((u) => u.toAmazonColIndex0 === 5)).toBe(true);
    expect(updates.find((u) => u.sheetRow === 3)).toBeUndefined(); // not enough after O3
    expect(updates.find((u) => u.sheetRow === 4)).toBeUndefined(); // already sent
    expect(updates.find((u) => u.asin === 'B0B')).toBeUndefined();
  });

  it('Home/Prep=sent subtracts already-sent qty from shipment budget (FIFO)', () => {
    const purchase = parsePurchaseSheetStageRows([
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Home/Prep',
        'Delivered ',
      ],
      ['1/11/2026', 'B0A', 'O1', '4', '£5', 'sent', 'Yes'],
      ['2/11/2026', 'B0A', 'O2', '6', '£5', 'HOME', 'Yes'],
    ]);
    const updates = planHomePrepSentUpdatesFromShipments({
      purchaseDelivered: purchase.delivered,
      toAmazonColIndex0: 5,
      shippedByAsin: new Map([['B0A', 4]]), // only covers already-sent O1
    });
    expect(updates).toEqual([]); // must not steal onto O2
  });

  it('To Amazon=sent planning is idempotent when all covered rows are sent', () => {
    const updates = planHomePrepSentUpdatesFromShipments({
      purchaseDelivered: [
        {
          asin: 'B0A',
          qty: 10,
          unitCost: 1,
          orderRef: 'O1',
          homePrep: 'PREP CENTER',
          toAmazonSent: true,
          finalComplete: false,
          finalRaw: '',
          purchaseDate: new Date('2026-11-01'),
          sheetRow: 2,
        },
      ],
      toAmazonColIndex0: 5,
      shippedByAsin: new Map([['B0A', 10]]),
    });
    expect(updates).toEqual([]);
  });

  it('Home/Prep=sent shipment planner ignores sales alone (use sales-balance)', () => {
    const purchase = parsePurchaseSheetStageRows([
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Home/Prep',
        'Delivered ',
        'Final',
      ],
      ['1/11/2026', 'B0A', 'O1', '4', '£5', 'HOME', 'Yes', ''],
      ['2/11/2026', 'B0A', 'O2', '6', '£5', 'HOME', 'Yes', ''],
    ]);
    // Deprecated alias: soldByAsin must not expand shipment coverage.
    const updates = planHomePrepSentUpdatesFromAmazonHeld({
      purchaseDelivered: purchase.delivered,
      toAmazonColIndex0: 5,
      amazonHeldByAsin: new Map([['B0A', 0]]),
      soldByAsin: new Map([['B0A', 4]]),
    });
    expect(updates).toEqual([]);
  });

  it('sales-balance marks oldest Delivered gaps when sold exceeds sheet sent', () => {
    const now = new Date('2026-12-01T12:00:00Z');
    const purchase = parsePurchaseSheetStageRows([
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Home/Prep',
        'Delivered ',
        'Final',
      ],
      // ~90 days old — eligible
      ['1/9/2026', 'B0A', 'O1', '4', '£5', 'HOME', 'Yes', ''],
      ['15/9/2026', 'B0A', 'O2', '6', '£5', 'PREP CENTER', 'Yes', ''],
      // recent — must NOT balance-mark
      ['20/11/2026', 'B0A', 'O3', '3', '£5', 'HOME', 'Yes', ''],
      // not delivered
      ['1/9/2026', 'B0A', 'O4', '5', '£5', 'HOME', 'No', ''],
    ]);

    const updates = planHomePrepSentUpdatesFromSalesBalance({
      purchaseDelivered: purchase.delivered,
      toAmazonColIndex0: 5,
      soldByAsin: new Map([['B0A', 4]]), // covers oldest O1 only
      now,
      minPurchaseAgeDays: SALES_BALANCE_MIN_PURCHASE_AGE_DAYS,
    });

    expect(updates.map((u) => u.sheetRow)).toEqual([2]); // O1
    expect(updates[0]?.reason).toBe('sales_balance');
    expect(updates.find((u) => u.sheetRow === 3)).toBeUndefined();
    expect(updates.find((u) => u.sheetRow === 4)).toBeUndefined(); // recent
  });

  it('sales-balance is after shipment: excludes rows already planned sent', () => {
    const now = new Date('2026-12-01T12:00:00Z');
    const purchase = parsePurchaseSheetStageRows([
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Home/Prep',
        'Delivered ',
        'Final',
      ],
      ['1/9/2026', 'B0A', 'O1', '4', '£5', 'HOME', 'Yes', ''],
      ['15/9/2026', 'B0A', 'O2', '6', '£5', 'HOME', 'Yes', ''],
    ]);

    const shipment = planHomePrepSentUpdatesFromShipments({
      purchaseDelivered: purchase.delivered,
      toAmazonColIndex0: 5,
      shippedByAsin: new Map([['B0A', 4]]), // covers O1
    });
    expect(shipment.map((u) => u.sheetRow)).toEqual([2]);

    const balance = planHomePrepSentUpdatesFromSalesBalance({
      purchaseDelivered: purchase.delivered,
      toAmazonColIndex0: 5,
      soldByAsin: new Map([['B0A', 10]]), // O1(4) via shipment + O2(6) via balance
      excludeSheetRows: new Set(shipment.map((u) => u.sheetRow)),
      now,
    });
    // O1 excluded but still consumes sold budget; remaining 6 → O2.
    expect(balance.map((u) => u.sheetRow)).toEqual([3]);
    expect(balance.every((u) => u.reason === 'sales_balance')).toBe(true);

    const noExtra = planHomePrepSentUpdatesFromSalesBalance({
      purchaseDelivered: purchase.delivered,
      toAmazonColIndex0: 5,
      soldByAsin: new Map([['B0A', 4]]), // only covers shipment O1
      excludeSheetRows: new Set(shipment.map((u) => u.sheetRow)),
      now,
    });
    expect(noExtra).toEqual([]);
  });

  it('sales-balance does not touch recent Delivered stock (Otamatone guard)', () => {
    const now = new Date('2026-12-01T12:00:00Z');
    const purchase = parsePurchaseSheetStageRows([
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Home/Prep',
        'Delivered ',
        'Final',
      ],
      ['20/11/2026', 'B0A', 'O1', '10', '£5', 'HOME', 'Yes', ''],
    ]);
    const updates = planHomePrepSentUpdatesFromSalesBalance({
      purchaseDelivered: purchase.delivered,
      toAmazonColIndex0: 5,
      soldByAsin: new Map([['B0A', 999]]),
      amazonHeldByAsin: new Map([['B0A', 0]]),
      now,
    });
    expect(updates).toEqual([]);
  });

  it('sales-balance held===0 expands budget when sales cover old open gap', () => {
    const now = new Date('2026-12-01T12:00:00Z');
    const purchase = parsePurchaseSheetStageRows([
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Home/Prep',
        'Delivered ',
        'Final',
      ],
      ['1/9/2026', 'B0A', 'O1', '4', '£5', 'sent', 'Yes', 'Complete'],
      ['15/9/2026', 'B0A', 'O2', '6', '£5', 'HOME', 'Yes', ''],
    ]);
    // sold=10 = alreadySent(4)+open(6); held=0 → clear O2 even though
    // sold-alreadySent=6 exactly (same as primary). Use sold=10, already=4.
    const updates = planHomePrepSentUpdatesFromSalesBalance({
      purchaseDelivered: purchase.delivered,
      toAmazonColIndex0: 5,
      soldByAsin: new Map([['B0A', 10]]),
      amazonHeldByAsin: new Map([['B0A', 0]]),
      now,
    });
    expect(updates.map((u) => u.sheetRow)).toEqual([3]);
  });

  it('sales-balance then Complete: FIFO marks sent then Complete on sold remainder', () => {
    const now = new Date('2026-12-01T12:00:00Z');
    const values = [
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Home/Prep',
        'Delivered ',
        'Final',
      ],
      ['1/9/2026', 'B0A', 'O1', '4', '£5', 'HOME', 'Yes', ''],
      ['15/9/2026', 'B0A', 'O2', '6', '£5', 'HOME', 'Yes', ''],
    ];
    const purchase = parsePurchaseSheetStageRows(values);
    // No shipment evidence
    const shipment = planHomePrepSentUpdatesFromShipments({
      purchaseDelivered: purchase.delivered,
      toAmazonColIndex0: 5,
      shippedByAsin: new Map([['B0A', 0]]),
    });
    expect(shipment).toEqual([]);

    const balance = planHomePrepSentUpdatesFromSalesBalance({
      purchaseDelivered: purchase.delivered,
      toAmazonColIndex0: 5,
      soldByAsin: new Map([['B0A', 4]]),
      now,
    });
    expect(balance.map((u) => u.sheetRow)).toEqual([2]);

    // Simulate sheet after balance write
    const afterSent = values.map((row, i) =>
      i === 1 ? [...row.slice(0, 5), 'sent', ...row.slice(6)] : [...row],
    );
    const parsedAfter = parsePurchaseSheetStageRows(afterSent);
    const complete = planFinalCompleteUpdatesFromSold({
      purchaseDelivered: parsedAfter.delivered,
      finalColIndex0: 7,
      soldByAsin: new Map([['B0A', 4]]),
    });
    expect(complete.map((u) => u.sheetRow)).toEqual([2]);
    expect(complete.find((u) => u.sheetRow === 3)).toBeUndefined();
  });

  it('Home/Prep=sent from shipments covers FIFO without sales', () => {
    const purchase = parsePurchaseSheetStageRows([
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Home/Prep',
        'Delivered ',
        'Final',
      ],
      ['1/11/2026', 'B0A', 'O1', '4', '£5', 'HOME', 'Yes', ''],
      ['2/11/2026', 'B0A', 'O2', '6', '£5', 'HOME', 'Yes', ''],
    ]);
    const updates = planHomePrepSentUpdatesFromShipments({
      purchaseDelivered: purchase.delivered,
      toAmazonColIndex0: 5,
      shippedByAsin: new Map([['B0A', 4]]),
    });
    expect(updates.map((u) => u.sheetRow)).toEqual([2]); // oldest 4 units
  });

  it('plans Final=Complete from sold FIFO on sent rows; skips already complete', () => {
    const purchase = parsePurchaseSheetStageRows([
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Home/Prep',
        'Delivered ',
        'Final',
      ],
      ['1/11/2026', 'B0A', 'O1', '4', '£5', 'sent', 'Yes', ''],
      ['2/11/2026', 'B0A', 'O2', '6', '£5', 'sent', 'Yes', ''],
      ['3/11/2026', 'B0A', 'O3', '2', '£5', 'sent', 'Yes', 'Complete'],
      ['1/11/2026', 'B0B', 'O4', '3', '£2', 'HOME', 'Yes', ''], // not sent
      ['1/11/2026', 'B0C', 'O5', '5', '£1', 'sent', 'Yes', 'Returned'],
    ]);

    const updates = planFinalCompleteUpdatesFromSold({
      purchaseDelivered: purchase.delivered,
      finalColIndex0: 7,
      soldByAsin: new Map([
        // 5 sold − 2 already Complete (O3) = 3 → covers O1 (4) only
        ['B0A', 5],
        ['B0B', 99],
        ['B0C', 99],
      ]),
    });

    expect(updates.map((u) => u.sheetRow).sort((a, b) => a - b)).toEqual([
      2, // O1
    ]);
    expect(updates.every((u) => u.finalColIndex0 === 7)).toBe(true);
    expect(updates.find((u) => u.sheetRow === 3)).toBeUndefined(); // budget used by O3
    expect(updates.find((u) => u.sheetRow === 4)).toBeUndefined(); // already Complete
    expect(updates.find((u) => u.asin === 'B0B')).toBeUndefined(); // not sent
    expect(updates.find((u) => u.asin === 'B0C')).toBeUndefined(); // protected
  });

  it('Final=Complete subtracts already-Complete qty from sold budget (FIFO)', () => {
    const purchase = parsePurchaseSheetStageRows([
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Home/Prep',
        'Delivered ',
        'Final',
      ],
      ['1/11/2026', 'B0A', 'O1', '4', '£5', 'sent', 'Yes', 'Complete'],
      ['2/11/2026', 'B0A', 'O2', '6', '£5', 'sent', 'Yes', ''],
    ]);
    const updates = planFinalCompleteUpdatesFromSold({
      purchaseDelivered: purchase.delivered,
      finalColIndex0: 7,
      soldByAsin: new Map([['B0A', 4]]),
    });
    expect(updates).toEqual([]); // must not mark O2 when sold only covers O1
  });

  it('Final=Complete planning is idempotent when sold rows already Complete', () => {
    const updates = planFinalCompleteUpdatesFromSold({
      purchaseDelivered: [
        {
          asin: 'B0A',
          qty: 10,
          unitCost: 1,
          orderRef: 'O1',
          homePrep: 'PREP CENTER',
          toAmazonSent: true,
          finalComplete: true,
          finalRaw: 'Complete',
          purchaseDate: new Date('2026-11-01'),
          sheetRow: 2,
        },
      ],
      finalColIndex0: 7,
      soldByAsin: new Map([['B0A', 10]]),
    });
    expect(updates).toEqual([]);
  });

  it('plans Final=Returned from returned FIFO on Complete sent rows', () => {
    const purchase = parsePurchaseSheetStageRows([
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Home/Prep',
        'Delivered ',
        'Final',
      ],
      ['1/11/2026', 'B0A', 'O1', '4', '£5', 'sent', 'Yes', 'Complete'],
      ['2/11/2026', 'B0A', 'O2', '6', '£5', 'sent', 'Yes', 'Complete'],
      ['3/11/2026', 'B0A', 'O3', '2', '£5', 'sent', 'Yes', ''],
      ['1/11/2026', 'B0B', 'O4', '3', '£2', 'sent', 'Yes', 'Returned'],
    ]);

    const updates = planFinalReturnedUpdatesFromReturns({
      purchaseDelivered: purchase.delivered,
      finalColIndex0: 7,
      returnedByAsin: new Map([
        ['B0A', 5], // covers O1 (4) then starts O2
        ['B0B', 99],
      ]),
    });

    expect(updates.map((u) => u.sheetRow).sort((a, b) => a - b)).toEqual([
      2, // O1 Complete → Returned
      3, // O2 Complete → Returned
    ]);
    expect(updates.find((u) => u.sheetRow === 4)).toBeUndefined(); // blank Final
    expect(updates.find((u) => u.asin === 'B0B')).toBeUndefined(); // already Returned
  });

  it('Final=Returned planning is idempotent when already Returned', () => {
    const updates = planFinalReturnedUpdatesFromReturns({
      purchaseDelivered: [
        {
          asin: 'B0A',
          qty: 10,
          unitCost: 1,
          orderRef: 'O1',
          homePrep: 'PREP CENTER',
          toAmazonSent: true,
          finalComplete: false,
          finalRaw: 'Returned',
          purchaseDate: new Date('2026-11-01'),
          sheetRow: 2,
        },
      ],
      finalColIndex0: 7,
      returnedByAsin: new Map([['B0A', 10]]),
    });
    expect(updates).toEqual([]);
  });

  it('plans Final status format backfill for Complete and Returned cells', () => {
    const formats = planFinalStatusFormatUpdates({
      finalColIndex0: 7,
      lines: [
        {
          asin: 'B0A',
          qty: 1,
          unitCost: 1,
          orderRef: 'O1',
          homePrep: 'PREP CENTER',
          toAmazonSent: true,
          finalComplete: true,
          finalRaw: 'Complete',
          purchaseDate: null,
          sheetRow: 2,
        },
        {
          asin: 'B0B',
          qty: 1,
          unitCost: 1,
          orderRef: 'O2',
          homePrep: 'PREP CENTER',
          toAmazonSent: true,
          finalComplete: false,
          finalRaw: 'Returned',
          purchaseDate: null,
          sheetRow: 3,
        },
        {
          asin: 'B0C',
          qty: 1,
          unitCost: 1,
          orderRef: 'O3',
          homePrep: 'PREP CENTER',
          toAmazonSent: true,
          finalComplete: false,
          finalRaw: '',
          purchaseDate: null,
          sheetRow: 4,
        },
      ],
    });
    expect(formats.map((f) => [f.sheetRow, f.status])).toEqual([
      [2, 'Complete'],
      [3, 'Returned'],
    ]);
    expect(formats[0].backgroundColor).toEqual(PURCHASE_SHEET_COMPLETE_BG);
    expect(formats[1].backgroundColor).toEqual(PURCHASE_SHEET_RETURNED_BG);
  });

  it('scans raw Final column including rows parse would skip (no ASIN/qty)', () => {
    const formats = planFinalStatusFormatUpdatesFromValues({
      finalColIndex0: 2,
      values: [
        ['ASIN', 'Units', 'Final'],
        ['B0A', '2', 'COMPLETE'],
        ['', '', 'complete'], // no ASIN — still format
        ['B0B', '0', 'Returned'], // qty 0 — still format
        ['B0C', '1', 'Ebay'],
        ['B0D', '1', 'pending return'],
        ['B0E', '1', ''],
      ],
    });
    expect(formats.map((f) => [f.sheetRow, f.status])).toEqual([
      [2, 'Complete'],
      [3, 'Complete'],
      [4, 'Returned'],
      [6, 'Returned'],
    ]);
  });

  it('builds purchased / prep candidates from Delivered flag only (ignores raw B30)', () => {
    const purchase = parsePurchaseSheetStageRows([
      [
        'Date',
        'ASIN',
        'Order Num',
        'Units',
        '£/Unit',
        'Home/Prep',
        'Delivered ',
      ],
      ['1/11/2026', 'B0OPEN', 'O1', '5', '£4', 'PREP CENTER', 'No'],
      ['1/11/2026', 'B0HOME', 'O2', '3', '£6', 'HOME', 'Yes'],
      ['1/11/2026', 'B0BOTH', 'O3', '4', '£8', 'PREP CENTER', 'No'],
    ]);
    const blue30 = parseBlue30ArrivedRows([
      [
        'Date',
        'Order Reference',
        'Supplier',
        'Amazon Product Name',
        'ASIN',
        'Quantity',
        'Quantity Received',
      ],
      ['1/11/2026', 'O3', 'S', 'X', 'B0BOTH', '4', '2'],
      // Historical received that used to inflate prep forever:
      ['1/11/2026', 'O4', 'S', 'Y', 'B0PREP', '10', '10'],
      ['1/01/2025', 'OLD', 'S', 'Z', 'B0HIST', '100', '100'],
    ]);

    const { purchasedByAsin, arrivedByAsin, sheetSentByAsin } =
      buildSheetPurchasedAndArrivedByAsin({
        purchaseInTransit: purchase.inTransit,
        purchaseDelivered: purchase.delivered,
        blue30Arrived: blue30.arrived,
      });

    expect(purchasedByAsin.get('B0OPEN')?.qty).toBe(5);
    expect(purchasedByAsin.get('B0OPEN')?.cost).toBe(20);
    // Still Delivered=No on sheet → stays purchased (sync would flip before this)
    expect(purchasedByAsin.get('B0BOTH')?.qty).toBe(4);
    expect(purchasedByAsin.get('B0HOME')).toBeUndefined();

    // Only Delivered=Yes sheet rows — not historical Blue30 received
    expect(arrivedByAsin.get('B0HOME')?.qty).toBe(3);
    expect(arrivedByAsin.get('B0HOME')?.cost).toBe(18);
    expect(arrivedByAsin.get('B0BOTH')).toBeUndefined();
    expect(arrivedByAsin.get('B0PREP')).toBeUndefined();
    expect(arrivedByAsin.get('B0HIST')).toBeUndefined();
    expect(sheetSentByAsin.size).toBe(0);
  });

  it('excludes To Amazon=sent from prep candidates and tracks sheet-sent qty', () => {
    const { arrivedByAsin, sheetSentByAsin } =
      buildSheetPurchasedAndArrivedByAsin({
        purchaseInTransit: [],
        purchaseDelivered: [
          {
            asin: 'B0A',
            qty: 4,
            unitCost: 5,
            orderRef: 'O1',
            homePrep: 'PREP CENTER',
            toAmazonSent: true,
            finalComplete: false,
            finalRaw: '',
            purchaseDate: new Date('2026-11-01'),
            sheetRow: 2,
          },
          {
            asin: 'B0A',
            qty: 6,
            unitCost: 5,
            orderRef: 'O2',
            homePrep: 'PREP CENTER',
            toAmazonSent: false,
            finalComplete: false,
            finalRaw: '',
            purchaseDate: new Date('2026-11-02'),
            sheetRow: 3,
          },
        ],
      });
    expect(arrivedByAsin.get('B0A')?.qty).toBe(6);
    expect(sheetSentByAsin.get('B0A')).toBe(4);
  });

  it('excludes Final=Complete from prep and sheet-sent (sold leaves Available stages)', () => {
    const { arrivedByAsin, sheetSentByAsin, purchasedByAsin } =
      buildSheetPurchasedAndArrivedByAsin({
        purchaseInTransit: [],
        purchaseDelivered: [
          {
            asin: 'B0A',
            qty: 4,
            unitCost: 5,
            orderRef: 'O1',
            homePrep: 'PREP CENTER',
            toAmazonSent: true,
            finalComplete: true,
            finalRaw: 'Complete',
            purchaseDate: new Date('2026-11-01'),
            sheetRow: 2,
          },
          {
            asin: 'B0A',
            qty: 6,
            unitCost: 5,
            orderRef: 'O2',
            homePrep: 'PREP CENTER',
            toAmazonSent: true,
            finalComplete: false,
            finalRaw: '',
            purchaseDate: new Date('2026-11-02'),
            sheetRow: 3,
          },
          {
            asin: 'B0A',
            qty: 2,
            unitCost: 5,
            orderRef: 'O3',
            homePrep: 'HOME',
            toAmazonSent: false,
            finalComplete: true,
            finalRaw: 'Complete',
            purchaseDate: new Date('2026-11-03'),
            sheetRow: 4,
          },
        ],
      });
    expect(sheetSentByAsin.get('B0A')).toBe(6); // only non-complete sent
    expect(arrivedByAsin.get('B0A')).toBeUndefined(); // complete prep excluded
    expect(purchasedByAsin.get('B0A')).toBeUndefined();
  });

  it('excludes Final=Returned from prep and sheet-sent', () => {
    const { arrivedByAsin, sheetSentByAsin } =
      buildSheetPurchasedAndArrivedByAsin({
        purchaseInTransit: [],
        purchaseDelivered: [
          {
            asin: 'B0A',
            qty: 4,
            unitCost: 5,
            orderRef: 'O1',
            homePrep: 'PREP CENTER',
            toAmazonSent: true,
            finalComplete: false,
            finalRaw: 'Returned',
            purchaseDate: new Date('2026-11-01'),
            sheetRow: 2,
          },
          {
            asin: 'B0A',
            qty: 3,
            unitCost: 5,
            orderRef: 'O2',
            homePrep: 'PREP CENTER',
            toAmazonSent: true,
            finalComplete: false,
            finalRaw: '',
            purchaseDate: new Date('2026-11-02'),
            sheetRow: 3,
          },
        ],
      });
    expect(sheetSentByAsin.get('B0A')).toBe(3);
    expect(arrivedByAsin.get('B0A')).toBeUndefined();
  });

  it('after sync-style Delivered flip, B30-received line moves from purchased to prep', () => {
    const { purchasedByAsin, arrivedByAsin } =
      buildSheetPurchasedAndArrivedByAsin({
        purchaseInTransit: [],
        purchaseDelivered: [
          {
            asin: 'B0PREP',
            qty: 10,
            unitCost: 7,
            orderRef: 'O4',
            homePrep: 'PREP CENTER',
            toAmazonSent: false,
            finalComplete: false,
            finalRaw: '',
            purchaseDate: new Date('2026-11-01'),
            sheetRow: 2,
          },
        ],
        blue30Arrived: [
          {
            asin: 'B0PREP',
            sku: null,
            qtyReceived: 10,
            qtyOrdered: 10,
            orderRef: 'O4',
            sheetRow: 3,
          },
        ],
      });
    expect(purchasedByAsin.get('B0PREP')).toBeUndefined();
    expect(arrivedByAsin.get('B0PREP')?.qty).toBe(10);
    expect(arrivedByAsin.get('B0PREP')?.cost).toBe(70);
  });

  it('Complete rows do not inflate prep clamp via sheet-sent', () => {
    const purchasedByAsin = new Map();
    const arrivedByAsin = new Map([
      [
        'B0A',
        { qty: 5, cost: 35, unitCostWeight: 35, unitCostQty: 5 },
      ],
    ]);
    // Only non-complete sent qty should be passed (complete already excluded upstream)
    const sheetSentByAsin = new Map([['B0A', 0]]);
    const tot = sumSheetAwareStockCostPipeline({
      skuRows: [
        {
          asin: 'B0A',
          availableQty: 0,
          inboundQty: 0,
          unitCost: 7,
        },
      ],
      purchasedByAsin,
      arrivedByAsin,
      sheetSentByAsin,
    });
    expect(tot.availableStockQty).toBe(0);
    expect(tot.stockForPrepQty).toBe(5);
  });

  it('does not double-clamp prep when sheet already marks sent rows', () => {
    const purchasedByAsin = new Map();
    const arrivedByAsin = new Map([
      [
        'B0A',
        { qty: 5, cost: 35, unitCostWeight: 35, unitCostQty: 5 },
      ],
    ]);
    const sheetSentByAsin = new Map([['B0A', 5]]);
    const tot = sumSheetAwareStockCostPipeline({
      skuRows: [
        {
          asin: 'B0A',
          availableQty: 3,
          inboundQty: 2,
          unitCost: 7,
        },
      ],
      purchasedByAsin,
      arrivedByAsin,
      sheetSentByAsin,
    });
    // Remaining prep row (5) must stay — held already explained by sheet-sent (5)
    expect(tot.stockForPrepQty).toBe(5);
    expect(tot.stockForPrepCost).toBe(35);
  });

  it('clamps prep by Amazon held — sent-in leaves prep (exclusivity)', () => {
    const purchasedByAsin = new Map([
      [
        'B0OPEN',
        { qty: 5, cost: 20, unitCostWeight: 20, unitCostQty: 5 },
      ],
    ]);
    const arrivedByAsin = new Map([
      [
        'B0PREP',
        { qty: 10, cost: 70, unitCostWeight: 70, unitCostQty: 10 },
      ],
    ]);
    const tot = sumSheetAwareStockCostPipeline({
      skuRows: [
        {
          asin: 'B0PREP',
          availableQty: 3,
          inboundQty: 2,
          unitCost: 7,
        },
        {
          asin: 'B0OPEN',
          availableQty: 0,
          inboundQty: 0,
          unitCost: 4,
        },
      ],
      purchasedByAsin,
      arrivedByAsin,
    });
    // prep = 10 delivered − 5 amazon held = 5 × £7
    expect(tot.stockForPrepQty).toBe(5);
    expect(tot.stockForPrepCost).toBe(35);
    expect(tot.availableStockQty).toBe(3);
    expect(tot.availableStockCost).toBe(21);
    expect(tot.stockSentQty).toBe(2);
    expect(tot.stockSentCost).toBe(14);
    expect(tot.stockPurchasedQty).toBe(5);
    expect(tot.stockPurchasedCost).toBe(20);
    expect(tot.totalCost).toBe(90);
  });

  it('does not keep historical delivered-as-prep after units are fully at Amazon', () => {
    const arrivedByAsin = new Map([
      [
        'B0OLD',
        { qty: 100, cost: 15000, unitCostWeight: 15000, unitCostQty: 100 },
      ],
    ]);
    const tot = sumSheetAwareStockCostPipeline({
      skuRows: [
        {
          asin: 'B0OLD',
          availableQty: 40,
          inboundQty: 60,
          unitCost: 150,
        },
      ],
      purchasedByAsin: new Map(),
      arrivedByAsin,
    });
    expect(tot.stockForPrepQty).toBe(0);
    expect(tot.stockForPrepCost).toBe(0);
    expect(tot.availableStockCost + tot.stockSentCost).toBe(15000);
  });

  describe('stageUnitProfit / missing fees', () => {
    it('returns null when fee estimate is missing (does not treat as £0)', () => {
      expect(stageUnitProfit(20, 5, null)).toBeNull();
      expect(stageUnitProfit(20, 5, undefined)).toBeNull();
      expect(stageUnitProfit(20, 5, 0)).toBeNull();
      expect(stageUnitProfit(20, 5, NaN)).toBeNull();
    });

    it('subtracts positive fee estimates', () => {
      expect(stageUnitProfit(20, 5, 3)).toBe(12);
    });

    it('excludes available/sent units from profit when fee is missing', () => {
      const tot = sumSheetAwareStockCostPipeline({
        skuRows: [
          {
            asin: 'B0FEE',
            availableQty: 4,
            inboundQty: 2,
            unitCost: 5,
            listedPrice: 20,
            feePerUnit: null,
          },
        ],
        purchasedByAsin: new Map(),
        arrivedByAsin: new Map(),
      });
      expect(tot.availableStockQty).toBe(4);
      expect(tot.availableStockCost).toBe(20);
      expect(tot.stockSentQty).toBe(2);
      expect(tot.stockSentCost).toBe(10);
      expect(tot.availableStockProfit).toBe(0);
      expect(tot.stockSentProfit).toBe(0);
      expect(tot.totalProfit).toBe(0);
    });

    it('includes available/sent profit only when fee estimate exists', () => {
      const tot = sumSheetAwareStockCostPipeline({
        skuRows: [
          {
            asin: 'B0FEE',
            availableQty: 4,
            inboundQty: 2,
            unitCost: 5,
            listedPrice: 20,
            feePerUnit: 3,
          },
        ],
        purchasedByAsin: new Map(),
        arrivedByAsin: new Map(),
      });
      // unit profit = 20 - 5 - 3 = 12; 4×12 + 2×12 = 72
      expect(tot.availableStockProfit).toBe(48);
      expect(tot.stockSentProfit).toBe(24);
      expect(tot.totalProfit).toBe(72);
    });

    it('excludes purchased/prep profit when fee is missing', () => {
      const tot = sumSheetAwareStockCostPipeline({
        skuRows: [],
        purchasedByAsin: new Map([
          [
            'B0BUY',
            { qty: 10, cost: 40, unitCostWeight: 40, unitCostQty: 10 },
          ],
        ]),
        arrivedByAsin: new Map([
          [
            'B0PREP',
            { qty: 5, cost: 25, unitCostWeight: 25, unitCostQty: 5 },
          ],
        ]),
        saleByAsin: new Map([
          [
            'B0BUY',
            { hypothetical: 15, listed: 14, feePerUnit: null },
          ],
          [
            'B0PREP',
            { hypothetical: 18, listed: 17, feePerUnit: null },
          ],
        ]),
      });
      expect(tot.stockPurchasedQty).toBe(10);
      expect(tot.stockForPrepQty).toBe(5);
      expect(tot.stockPurchasedProfit).toBe(0);
      expect(tot.stockForPrepProfit).toBe(0);
      expect(tot.totalProfit).toBe(0);
    });
  });

  describe('mergeStageSalePriceForAsin', () => {
    it('does not let an unpriced SUP sibling overwrite a priced product fee', () => {
      const priced = mergeStageSalePriceForAsin(undefined, {
        hypothetical: null,
        listed: 265,
        feePerUnit: 21.72,
        feeUpdatedAtMs: 1000,
      });
      const afterSup = mergeStageSalePriceForAsin(priced, {
        hypothetical: null,
        listed: null,
        feePerUnit: 3.85,
        feeUpdatedAtMs: 2000,
      });
      expect(toStageSalePrice(afterSup)).toEqual({
        hypothetical: null,
        listed: 265,
        feePerUnit: 21.72,
      });
      expect(afterSup.feeFromPricedProduct).toBe(true);
    });

    it('lets a fresher priced fee replace an older priced fee', () => {
      const older = mergeStageSalePriceForAsin(undefined, {
        hypothetical: null,
        listed: 39,
        feePerUnit: 7.0,
        feeUpdatedAtMs: 1000,
      });
      const newer = mergeStageSalePriceForAsin(older, {
        hypothetical: null,
        listed: 39,
        feePerUnit: 7.97,
        feeUpdatedAtMs: 2000,
      });
      expect(newer.feePerUnit).toBe(7.97);
    });

    it('keeps first positive listed when a later row has no price', () => {
      const first = mergeStageSalePriceForAsin(undefined, {
        hypothetical: 180,
        listed: 175,
        feePerUnit: 30,
        feeUpdatedAtMs: 1,
      });
      const second = mergeStageSalePriceForAsin(first, {
        hypothetical: null,
        listed: null,
        feePerUnit: null,
      });
      expect(second.hypothetical).toBe(180);
      expect(second.listed).toBe(175);
      expect(second.feePerUnit).toBe(30);
    });
  });
});
