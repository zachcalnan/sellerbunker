import {
  fulfillableQtyFromInventoryDetails,
  inboundQtyFromInventoryDetails,
  isBlankProductCatalogAttr,
  parseFbaInventoryProductName,
  resolvedCurrentQty,
  resolvedInboundQty,
} from './fba-inventory-summary-parse.util';

describe('parseFbaInventoryProductName', () => {
  it('reads productName from inventory summary', () => {
    expect(
      parseFbaInventoryProductName({
        sellerSku: '0D-806R-JR8R',
        asin: 'B0FLYMMYQR',
        productName:
          'Ninja Speedi 12-in-1 Multi-Cooker, Air Fryer and Slow Cooker, Grey ON500UK',
      }),
    ).toBe(
      'Ninja Speedi 12-in-1 Multi-Cooker, Air Fryer and Slow Cooker, Grey ON500UK',
    );
  });

  it('reads ProductName and trims', () => {
    expect(
      parseFbaInventoryProductName({ ProductName: '  Title  ' }),
    ).toBe('Title');
  });

  it('returns null when missing or blank', () => {
    expect(parseFbaInventoryProductName(null)).toBeNull();
    expect(parseFbaInventoryProductName({})).toBeNull();
    expect(parseFbaInventoryProductName({ productName: '  ' })).toBeNull();
  });
});

describe('inboundQtyFromInventoryDetails', () => {
  it('counts inbound shipped from the plain SP-API keys', () => {
    expect(
      inboundQtyFromInventoryDetails({
        fulfillableQuantity: 0,
        inboundWorkingQuantity: 0,
        inboundShippedQuantity: 10,
        inboundReceivingQuantity: 0,
      }),
    ).toBe(10);
    expect(
      fulfillableQtyFromInventoryDetails({
        fulfillableQuantity: 0,
        inboundShippedQuantity: 10,
      }),
    ).toBe(0);
  });

  it('still reads afnInbound keys', () => {
    expect(
      inboundQtyFromInventoryDetails({
        afnInboundWorkingQuantity: 1,
        afnInboundShippedQuantity: 2,
        afnInboundReceivingQuantity: 3,
      }),
    ).toBe(6);
  });
});

describe('resolvedInboundQty', () => {
  it('uses inbound shipped when the stored inbound total is 0', () => {
    expect(
      resolvedInboundQty({
        inboundQty: 0,
        inboundWorkingQty: 0,
        inboundShippedQty: 10,
        inboundReceivingQty: 0,
      }),
    ).toBe(10);
  });

  it('adds omitted inbound units back onto a zero total', () => {
    expect(
      resolvedCurrentQty({
        currentQty: 0,
        inboundQty: 0,
        inboundShippedQty: 10,
      }),
    ).toBe(10);
  });
});

describe('isBlankProductCatalogAttr', () => {
  it('treats null/undefined/whitespace as blank', () => {
    expect(isBlankProductCatalogAttr(null)).toBe(true);
    expect(isBlankProductCatalogAttr(undefined)).toBe(true);
    expect(isBlankProductCatalogAttr('')).toBe(true);
    expect(isBlankProductCatalogAttr('  ')).toBe(true);
    expect(isBlankProductCatalogAttr('Ninja')).toBe(false);
  });
});
