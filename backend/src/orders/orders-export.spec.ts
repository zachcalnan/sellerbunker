import { OrdersExportService } from './orders-export.service';
import {
  mapOrderItem,
  orderFlag,
  parseOrdersExportTake,
  resolveWindow,
  summariseBySku,
} from './orders-export.util';

const PII = {
  BuyerInfo: { BuyerEmail: 'buyer@example.com', BuyerName: 'Jane Buyer' },
  ShippingAddress: {
    Name: 'Jane Buyer',
    AddressLine1: '1 Test Street',
    Phone: '07000000000',
    PostalCode: 'AB1 2CD',
  },
  BuyerTaxInformation: { BuyerTaxRegistrationId: 'GB123' },
};

function item(o: Partial<any> & { id: string; userId: string }) {
  return {
    orderDbId: `db-${o.id}`,
    orderId: `203-${o.id}`,
    orderItemId: `oi-${o.id}`,
    marketplace: 'amazon',
    sku: 'SKU-A',
    asin: 'B000A',
    quantity: 1,
    revenueTotal: 20,
    shippingChargedTotal: 0,
    taxChargedTotal: 0,
    amazonFeesTotal: -5,
    feesSource: 'finances',
    settledReferralFeeTotal: -3,
    settledFbaFeeTotal: -2,
    settledDigitalServiceFeeTotal: 0,
    cogsTotal: 10,
    profit: 5,
    rawResponse: {
      Title: 'Item A',
      ItemPrice: { Amount: '20.00' },
      ItemTax: { Amount: '0' },
      PromotionDiscount: { Amount: '1.00' },
      ShippingPrice: { Amount: '0' },
      ...PII,
    },
    orderDate: new Date('2026-12-10T10:00:00Z'),
    updatedAt: new Date('2026-12-10T11:00:00Z'),
    product: { title: 'Product A' },
    order: {
      amazonOrderStatus: 'Shipped',
      updatedAt: new Date('2026-12-10T11:00:00Z'),
      rawResponse: {
        LastUpdateDate: '2026-12-11T09:00:00Z',
        OrderStatus: 'Shipped',
        FulfillmentChannel: 'AFN',
        SalesChannel: 'Amazon.co.uk',
        ...PII,
      },
    },
    ...o,
  };
}

function matches(row: any, where: any): boolean {
  if (where.userId?.in && !where.userId.in.includes(row.userId)) return false;
  if (where.id && row.id !== where.id) return false;
  if (where.sku && row.sku !== where.sku) return false;
  if (where.asin && row.asin !== where.asin) return false;
  if (where.orderDate?.gte && row.orderDate < where.orderDate.gte) return false;
  if (where.orderDate?.lte && row.orderDate > where.orderDate.lte) return false;
  return true;
}

function makePrisma(rows: any[]) {
  const sorted = () =>
    [...rows].sort(
      (a, b) =>
        b.orderDate.getTime() - a.orderDate.getTime() || (a.id < b.id ? 1 : -1),
    );
  return {
    orderItem: {
      count: jest.fn(
        async ({ where }: any) => rows.filter((r) => matches(r, where)).length,
      ),
      findMany: jest.fn(async ({ where, take, cursor, skip }: any) => {
        let list = sorted().filter((r) => matches(r, where));
        if (cursor) {
          const idx = list.findIndex((r) => r.id === cursor.id);
          list = idx >= 0 ? list.slice(idx + (skip ?? 0)) : [];
        }
        return list.slice(0, take);
      }),
      findFirst: jest.fn(async ({ where }: any) => {
        const list = sorted().filter((r) => matches(r, where));
        return list[0] ?? null;
      }),
    },
    sellerAccount: {
      findMany: jest.fn(async ({ where }: any) =>
        [
          {
            userId: 'u-own',
            marketplace: 'amazon',
            isActive: true,
            ordersLastSyncedAt: new Date('2026-12-15T10:00:00Z'),
          },
          {
            userId: 'u-other',
            marketplace: 'amazon',
            isActive: true,
            ordersLastSyncedAt: new Date('2026-12-15T10:30:00Z'),
          },
        ].filter((a) => where.userId.in.includes(a.userId)),
      ),
    },
  };
}

const users = {
  getOrgMemberUserIds: jest.fn(async (orgId: string) =>
    orgId === 'org-own' ? ['u-own'] : orgId === 'org-other' ? ['u-other'] : [],
  ),
};

const base = {
  since: new Date('2026-11-15T00:00:00Z'),
  until: new Date('2026-12-15T23:59:59Z'),
  take: 100,
  cursor: null,
  sku: null,
  asin: null,
};

describe('OrdersExportService org scoping', () => {
  const rows = [
    item({ id: 'aaaaaaaa-0001', userId: 'u-own', sku: 'SKU-A' }),
    item({
      id: 'aaaaaaaa-0002',
      userId: 'u-own',
      sku: 'SKU-B',
      orderDate: new Date('2026-12-12T10:00:00Z'),
    }),
    item({
      id: 'bbbbbbbb-0001',
      userId: 'u-other',
      sku: 'OTHER-SKU',
      orderDate: new Date('2026-12-13T10:00:00Z'),
    }),
    item({
      id: 'aaaaaaaa-0003',
      userId: 'u-own',
      sku: 'SKU-OLD',
      orderDate: new Date('2026-10-01T10:00:00Z'),
    }),
  ];

  it('returns only the configured org members’ orders, inside the window', async () => {
    const svc = new OrdersExportService(makePrisma(rows) as any, users as any);
    const out = await svc.exportForApiKey('org-own', base);
    expect(out.items.map((i) => i.sku).sort()).toEqual(['SKU-A', 'SKU-B']);
    expect(JSON.stringify(out)).not.toContain('OTHER-SKU');
    expect(out.summary.bySku.map((s) => s.sku)).not.toContain('OTHER-SKU');
    expect(out.freshness.ordersLastSyncedAt).toBe('2026-12-15T10:00:00.000Z');
  });

  it('returns nothing for an org with no members', async () => {
    const svc = new OrdersExportService(makePrisma(rows) as any, users as any);
    const out = await svc.exportForApiKey('org-unknown', base);
    expect(out.items).toEqual([]);
    expect(out.summary.units).toBe(0);
  });

  it('rejects a cursor that belongs to another org', async () => {
    const svc = new OrdersExportService(makePrisma(rows) as any, users as any);
    await expect(
      svc.exportForApiKey('org-own', { ...base, cursor: 'bbbbbbbb-0001' }),
    ).rejects.toThrow('cursor is invalid');
  });
});

describe('OrdersExportService pagination', () => {
  const rows = Array.from({ length: 5 }, (_, i) =>
    item({
      id: `cccccccc-000${i}`,
      userId: 'u-own',
      orderDate: new Date(Date.UTC(2026, 11, 10 + i, 8)),
    }),
  );

  it('pages through with nextCursor and no duplicates', async () => {
    const svc = new OrdersExportService(makePrisma(rows) as any, users as any);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const out = await svc.exportForApiKey('org-own', {
        ...base,
        take: 2,
        cursor,
      });
      seen.push(...out.items.map((i) => i.id));
      cursor = out.page.nextCursor;
      pages += 1;
      expect(out.page.totalItems).toBe(5);
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect(seen[0]).toBe('cccccccc-0004');
  });

  it('summary covers the whole window, not just the page', async () => {
    const svc = new OrdersExportService(makePrisma(rows) as any, users as any);
    const out = await svc.exportForApiKey('org-own', { ...base, take: 2 });
    expect(out.items).toHaveLength(2);
    expect(out.summary.units).toBe(5);
  });
});

describe('PII exclusion', () => {
  it('never copies buyer name, email, address or phone', async () => {
    const svc = new OrdersExportService(
      makePrisma([item({ id: 'dddddddd-0001', userId: 'u-own' })]) as any,
      users as any,
    );
    const out = await svc.exportForApiKey('org-own', base);
    const text = JSON.stringify(out);
    for (const leak of [
      'buyer@example.com',
      'Jane Buyer',
      '1 Test Street',
      '07000000000',
      'AB1 2CD',
      'GB123',
      'BuyerInfo',
      'ShippingAddress',
      'rawResponse',
    ]) {
      expect(text).not.toContain(leak);
    }
    const it = out.items[0];
    expect(it.fulfilmentChannel).toBe('AFN');
    expect(it.fulfilment).toBe('FBA');
    expect(it.salesChannel).toBe('Amazon.co.uk');
    expect(it.lastUpdate).toBe('2026-12-11T09:00:00.000Z');
    expect(it.promotionDiscount).toBe(1);
    expect(it.profit).toBe(5);
    expect(it.roiPct).toBe(50);
    expect(it.netProceeds).toBe(15);
  });
});

describe('helpers', () => {
  it('clamps take to 1..500', () => {
    expect(parseOrdersExportTake(undefined)).toBe(100);
    expect(parseOrdersExportTake('9999')).toBe(500);
    expect(parseOrdersExportTake('0')).toBe(1);
  });

  it('defaults the window to 30 days and rejects bad input', () => {
    const now = new Date('2026-12-15T10:00:00Z');
    const w = resolveWindow(undefined, undefined, now);
    expect(w.since.toISOString()).toBe('2026-11-15T10:00:00.000Z');
    expect(() => resolveWindow('yesterday', undefined, now)).toThrow();
    expect(() => resolveWindow('2026-12-10', '2026-12-01', now)).toThrow();
  });

  it('flags cancelled / returned orders and leaves them out of sale totals', () => {
    expect(orderFlag('Canceled')).toBe('cancelled');
    expect(orderFlag('Shipped')).toBeNull();
    const mapped = [
      mapOrderItem(item({ id: 'e1', userId: 'u-own' }) as any),
      mapOrderItem(
        item({
          id: 'e2',
          userId: 'u-own',
          order: {
            amazonOrderStatus: 'Canceled',
            rawResponse: {},
            updatedAt: null,
          },
        }) as any,
      ),
    ];
    const [s] = summariseBySku(mapped);
    expect(s.units).toBe(1);
    expect(s.excludedUnits).toBe(1);
  });
});
