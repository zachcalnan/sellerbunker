import {
  filterLedgerEventsForSku,
  parseInventorySummaryDetail,
  parseLedgerDetailReport,
} from './unfulfillable-detail.util';

describe('parseInventorySummaryDetail', () => {
  it('returns the full unfulfillable, reserved, and researching breakdowns', () => {
    const parsed = parseInventorySummaryDetail({
      sellerSku: 'WG-FSVU-P85J',
      asin: 'B00TEST',
      inventoryDetails: {
        unfulfillableQuantity: {
          customerDamagedQuantity: 1,
          warehouseDamagedQuantity: 2,
          distributorDamagedQuantity: 3,
          carrierDamagedQuantity: 4,
          defectiveQuantity: 5,
          expiredQuantity: 6,
          totalUnfulfillableQuantity: 21,
        },
        reservedQuantity: {
          pendingCustomerOrderQuantity: 1,
          pendingTransshipmentQuantity: 2,
          fcProcessingQuantity: 3,
          totalReservedQuantity: 6,
        },
        researchingQuantity: {
          totalResearchingQuantity: 2,
          researchingQuantityBreakdown: [{ name: 'researchingQuantityInShortTerm', quantity: 2 }],
        },
      },
    });
    expect(parsed.unfulfillableQuantity.distributorDamagedQuantity).toBe(3);
    expect(parsed.unfulfillableQuantity.totalUnfulfillableQuantity).toBe(21);
    expect(parsed.reservedQuantity.fcProcessingQuantity).toBe(3);
    expect(parsed.researchingQuantity.researchingQuantityBreakdown[0].quantity).toBe(2);
  });
});

describe('parseLedgerDetailReport', () => {
  it('keeps ledger event fields and drops unrelated SKUs', () => {
    const text = [
      'Date\tFNSKU\tASIN\tMSKU\tTitle\tEvent Type\tReference ID\tQuantity\tFulfillment Center\tDisposition\tReason\tCountry',
      '2026-12-01\tX001\tB00TEST\tWG-FSVU-P85J\tWidget\tCustomerReturns\tFBA123\t-1\tLTN1\tCUSTOMER_DAMAGED\tQ\tGB',
      '2026-12-02\tX002\tB00OTHER\tOTHER-SKU\tOther\tReceipts\tFBA999\t5\tLTN1\tSELLABLE\t\tGB',
    ].join('\n');
    const events = parseLedgerDetailReport(text);
    expect(events).toHaveLength(2);
    const filtered = filterLedgerEventsForSku(events, 'WG-FSVU-P85J', 'B00TEST');
    expect(filtered).toHaveLength(1);
    expect(filtered[0]).toMatchObject({
      eventType: 'CustomerReturns',
      referenceId: 'FBA123',
      quantity: -1,
      disposition: 'CUSTOMER_DAMAGED',
      reason: 'Q',
      fulfillmentCenter: 'LTN1',
    });
    expect(JSON.stringify(filtered[0])).not.toMatch(/customer-comments|buyer/i);
  });
});
