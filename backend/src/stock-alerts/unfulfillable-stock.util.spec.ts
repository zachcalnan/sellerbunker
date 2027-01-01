import {
  pickLatestUnfulfillableRows,
  unfulfillableFieldsFromSummary,
  unfulfillableStockFromStoredRow,
} from './unfulfillable-stock.util';

const DETAIL = {
  sellerSku: 'WG-FSVU-P85J',
  asin: 'B0D6C59ZWB',
  inventoryDetails: {
    unfulfillableQuantity: {
      customerDamagedQuantity: 0,
      warehouseDamagedQuantity: 0,
      distributorDamagedQuantity: 0,
      carrierDamagedQuantity: 0,
      defectiveQuantity: 10,
      expiredQuantity: 0,
      totalUnfulfillableQuantity: 10,
    },
  },
};

describe('unfulfillableFieldsFromSummary', () => {
  it('saves all six reason fields from getInventorySummaries details=true', () => {
    expect(unfulfillableFieldsFromSummary(DETAIL)).toEqual({
      unfulfillableQty: 10,
      customerDamagedQty: 0,
      warehouseDamagedQty: 0,
      distributorDamagedQty: 0,
      carrierDamagedQty: 0,
      defectiveQty: 10,
      expiredQty: 0,
    });
  });

  it('uses the bucket sum when Amazon omits totalUnfulfillableQuantity', () => {
    const fields = unfulfillableFieldsFromSummary({
      inventoryDetails: {
        unfulfillableQuantity: { defectiveQuantity: 10 },
      },
    });
    expect(fields.unfulfillableQty).toBe(10);
    expect(fields.defectiveQty).toBe(10);
  });
});

describe('unfulfillableStockFromStoredRow', () => {
  it('reads defective qty from rawJson when the stored reason column is still 0', () => {
    const view = unfulfillableStockFromStoredRow({
      unfulfillableQty: 10,
      defectiveQty: 0,
      rawJson: DETAIL,
    });
    expect(view.unfulfillableQty).toBe(10);
    expect(view.reason).toBe('defective 10');
  });
});

describe('pickLatestUnfulfillableRows', () => {
  it('keeps the SKU copy that actually has unfulfillable stock', () => {
    const picked = pickLatestUnfulfillableRows([
      {
        sku: 'WG-FSVU-P85J',
        marketplaceId: 'A1F83G8C2ARO7P',
        unfulfillableQty: 0,
        updatedAt: '2027-01-01T15:53:00Z',
      },
      {
        sku: 'WG-FSVU-P85J',
        marketplaceId: 'A1F83G8C2ARO7P',
        unfulfillableQty: 10,
        defectiveQty: 10,
        updatedAt: '2027-01-01T17:18:00Z',
      },
    ]);
    expect(picked).toHaveLength(1);
    expect(unfulfillableStockFromStoredRow(picked[0]).unfulfillableQty).toBe(10);
  });
});
