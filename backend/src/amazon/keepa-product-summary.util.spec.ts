import { unixMsToKeepaMinutes } from './keepa-deal-check.util';
import {
  compactSalesRankHistory,
  resolveKeepaMarketplace,
  summarizeKeepaProduct,
} from './keepa-product-summary.util';
import type { KeepaProductPayload } from './keepa.client';

describe('keepa-product-summary.util', () => {
  it('defaults marketplace to UK domain 2', () => {
    expect(resolveKeepaMarketplace()).toEqual({
      domainId: 2,
      marketplace: 'UK',
      currency: 'GBP',
    });
    expect(resolveKeepaMarketplace('A1F83G8C2ARO7P').domainId).toBe(2);
    expect(resolveKeepaMarketplace('US').domainId).toBe(1);
  });

  it('maps Keepa stats, prices, and a daily sales-rank history', () => {
    const now = Date.UTC(2026, 5, 10, 12, 0, 0);
    const t0 = unixMsToKeepaMinutes(Date.UTC(2026, 5, 1, 8, 0, 0));
    const t1 = unixMsToKeepaMinutes(Date.UTC(2026, 5, 1, 18, 0, 0));
    const t2 = unixMsToKeepaMinutes(Date.UTC(2026, 5, 8, 12, 0, 0));
    const current = Array(19).fill(-1);
    const avg90 = Array(19).fill(-1);
    current[0] = 1299;
    current[1] = 999;
    current[3] = 4200;
    current[18] = 1099;
    avg90[0] = 1400;
    avg90[1] = 1100;
    avg90[3] = 5100.4;
    avg90[18] = 1200;
    const avg30 = Array(19).fill(-1);
    const avg180 = Array(19).fill(-1);
    avg30[3] = 4000;
    avg180[3] = 6000;
    const sales = Array(19).fill(-1);
    const product: KeepaProductPayload = {
      asin: 'B0TESTASIN',
      title: 'Example kettle',
      salesRankReference: 11052681,
      categoryTree: [
        { catId: 11052681, name: 'Home & Kitchen' },
        { catId: 11712151, name: 'Kettles' },
      ],
      monthlySold: 320,
      csv: [sales, sales, sales, [t0, 8000, t1, 7500, t2, -1, t2 + 30, 4300]],
      stats: {
        current,
        avg30,
        avg90,
        avg180,
        salesRankDrops30: 12,
        salesRankDrops90: 40,
        salesRankDrops180: 90,
        totalOfferCount: 7,
      },
    };
    const summary = summarizeKeepaProduct(product, 2, now);
    expect(summary.title).toBe('Example kettle');
    expect(summary.category).toBe('Home & Kitchen');
    expect(summary.salesRank).toBe(4200);
    expect(summary.avgRank30).toBe(4000);
    expect(summary.avgRank90).toBe(5100);
    expect(summary.avgRank180).toBe(6000);
    expect(summary.salesRankDrops90).toBe(40);
    expect(summary.monthlySold).toBe(320);
    expect(summary.offerCount).toBe(7);
    expect(summary.buyBox).toEqual({ current: 10.99, avg90: 12 });
    expect(summary.amazon.current).toBe(12.99);
    expect(summary.new.current).toBe(9.99);
    expect(compactSalesRankHistory(product.csv, now)).toEqual([
      { date: '2026-06-01', rank: 7500 },
      { date: '2026-06-08', rank: 4300 },
    ]);
  });
});
