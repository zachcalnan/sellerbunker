import {
  approachingAgedQty,
  expiringWithinDays,
  parseCustomerReturnsReport,
  parseInventoryPlanningReport,
} from './stock-alert-reports.util';

describe('parseCustomerReturnsReport', () => {
  it('keeps SKU and disposition and drops buyer comments', () => {
    const text = [
      'return-date\torder-id\tsku\tasin\tfnsku\tquantity\tdetailed-disposition\treason\tstatus\tcustomer-comments',
      '2026-12-01\t123-456\tSKU-1\tB00TEST\tX001\t1\tCUSTOMER_DAMAGED\tUNWANTED\tUnit returned\tPlease refund, my name is Jane',
    ].join('\n');
    const rows = parseCustomerReturnsReport(text);
    expect(rows).toHaveLength(1);
    expect(rows[0].sku).toBe('SKU-1');
    expect(rows[0].detailedDisposition).toBe('CUSTOMER_DAMAGED');
    expect(JSON.stringify(rows[0])).not.toMatch(/Jane/);
    expect(JSON.stringify(rows[0])).not.toMatch(/customer-comments/);
  });
});

describe('parseInventoryPlanningReport', () => {
  it('reads age buckets and optional expiry', () => {
    const text = [
      'sku\tasin\tmarketplace\tavailable\tinv-age-91-to-180-days\tinv-age-181-to-270-days\texpiration-date',
      'SKU-1\tB00TEST\tA1F83G8C2ARO7P\t4\t3\t1\t2027-02-01',
    ].join('\n');
    const rows = parseInventoryPlanningReport(text);
    expect(rows[0].age91To180Qty).toBe(3);
    expect(approachingAgedQty(rows[0])).toBe(3);
    expect(expiringWithinDays(rows[0].expirationDate, new Date('2027-01-01T00:00:00Z'), 60)).toBe(true);
  });
});
