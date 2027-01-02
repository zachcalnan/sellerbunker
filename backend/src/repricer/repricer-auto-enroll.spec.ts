import { RepricerService } from './repricer.service';

const ORG = 'org-own';
const USER = 'user-own';
const RULE = { id: 'rule-15', orgId: ORG, name: '15% 6 months', rule1MinRoiPct: 15 };

type ProductRow = {
  id: string;
  userId: string;
  sku: string;
  asin: string | null;
  title: string;
  imageUrl: string | null;
  availableQty: number;
  totalQty: number;
};

type SelectedRow = {
  id: string;
  orgId: string;
  productId: string;
  ruleSetId: string | null;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
  minListPrice: number | null;
  maxListPrice: number | null;
  stayHigh: boolean;
};

type LogRow = {
  id: string;
  orgId: string;
  productId: string;
  firstEnrolledAt: Date;
  optedOutAt: Date | null;
  reason: string | null;
};

function makeStore() {
  const products: ProductRow[] = [];
  const selected: SelectedRow[] = [];
  const logs: LogRow[] = [];
  let seq = 1;
  const nextId = (prefix: string) => `${prefix}-${seq++}`;

  const productById = (id: string) => products.find((p) => p.id === id) ?? null;

  const prisma = {
    product: {
      findMany: async (args: any) => {
        const ids: string[] | undefined = args?.where?.id?.in;
        const userIds: string[] = args?.where?.userId?.in ?? [];
        const minAvailable = args?.where?.inventory?.availableQty?.gt;
        return products
          .filter((p) => userIds.includes(p.userId))
          .filter((p) => (ids ? ids.includes(p.id) : true))
          .filter((p) => (minAvailable != null ? p.availableQty > minAvailable : true))
          .filter((p) => (args?.where?.sku?.not === '' ? p.sku !== '' : true))
          .filter((p) => {
            const banned: string[] = args?.where?.NOT?.sku?.in ?? [];
            return !banned.includes(p.sku);
          })
          .filter((p) => (args?.where?.asin?.not === null ? p.asin != null : true))
          .map((p) => ({ id: p.id, sku: p.sku, asin: p.asin }));
      },
      findFirst: async (args: any) => {
        const userIds: string[] = args?.where?.userId?.in ?? [];
        const row = products.find((p) => p.id === args?.where?.id && userIds.includes(p.userId));
        return row ? { id: row.id } : null;
      },
    },
    repricerRuleSet: {
      findMany: async () => [RULE],
      findFirst: async (args: any) =>
        args?.where?.id === RULE.id && args?.where?.orgId === ORG ? { id: RULE.id } : null,
    },
    repricerSelectedSku: {
      findMany: async (args: any) => {
        let rows = selected.filter((r) => r.orgId === args?.where?.orgId);
        if (args?.where?.productId?.in) {
          rows = rows.filter((r) => args.where.productId.in.includes(r.productId));
        }
        if (args?.where?.enabled === true) rows = rows.filter((r) => r.enabled);
        return rows.map((r) => {
          const p = productById(r.productId);
          return {
            ...r,
            product: p
              ? { id: p.id, sku: p.sku, asin: p.asin, title: p.title, imageUrl: p.imageUrl }
              : { id: r.productId, sku: '', asin: null, title: null, imageUrl: null },
            ruleSet: r.ruleSetId === RULE.id ? { id: RULE.id, name: RULE.name } : null,
          };
        });
      },
      findUnique: async (args: any) => {
        const key = args?.where?.orgId_productId;
        return (
          selected.find((r) => r.orgId === key.orgId && r.productId === key.productId) ?? null
        );
      },
      createMany: async (args: any) => {
        for (const row of args.data ?? []) {
          if (selected.some((s) => s.orgId === row.orgId && s.productId === row.productId)) continue;
          selected.push({
            id: nextId('sel'),
            orgId: row.orgId,
            productId: row.productId,
            ruleSetId: row.ruleSetId ?? null,
            enabled: row.enabled !== false,
            createdAt: new Date(),
            updatedAt: new Date(),
            minListPrice: null,
            maxListPrice: null,
            stayHigh: false,
          });
        }
        return { count: (args.data ?? []).length };
      },
      updateMany: async (args: any) => {
        let count = 0;
        for (const row of selected) {
          if (row.orgId !== args.where.orgId) continue;
          if (args.where.productId && row.productId !== args.where.productId) continue;
          Object.assign(row, args.data, { updatedAt: new Date() });
          count += 1;
        }
        return { count };
      },
      upsert: async (args: any) => {
        const key = args.where.orgId_productId;
        const existing = selected.find((r) => r.orgId === key.orgId && r.productId === key.productId);
        if (existing) {
          Object.assign(existing, args.update, { updatedAt: new Date() });
          return existing;
        }
        const created: SelectedRow = {
          id: nextId('sel'),
          orgId: args.create.orgId,
          productId: args.create.productId,
          ruleSetId: args.create.ruleSetId ?? null,
          enabled: args.create.enabled !== false,
          createdAt: new Date(),
          updatedAt: new Date(),
          minListPrice: null,
          maxListPrice: null,
          stayHigh: false,
        };
        selected.push(created);
        return created;
      },
      delete: async (args: any) => {
        const key = args.where.orgId_productId;
        const idx = selected.findIndex((r) => r.orgId === key.orgId && r.productId === key.productId);
        if (idx >= 0) selected.splice(idx, 1);
        return {};
      },
    },
    repricerAutoEnrollLog: {
      findMany: async (args: any) => {
        let rows = logs.filter((r) => r.orgId === args?.where?.orgId);
        if (args?.where?.productId?.in) {
          rows = rows.filter((r) => args.where.productId.in.includes(r.productId));
        }
        return rows;
      },
      createMany: async (args: any) => {
        for (const row of args.data ?? []) {
          if (logs.some((l) => l.orgId === row.orgId && l.productId === row.productId)) continue;
          logs.push({
            id: nextId('log'),
            orgId: row.orgId,
            productId: row.productId,
            firstEnrolledAt: row.firstEnrolledAt,
            optedOutAt: row.optedOutAt ?? null,
            reason: row.reason ?? null,
          });
        }
        return { count: (args.data ?? []).length };
      },
      upsert: async (args: any) => {
        const key = args.where.orgId_productId;
        const existing = logs.find((r) => r.orgId === key.orgId && r.productId === key.productId);
        if (existing) {
          Object.assign(existing, args.update);
          return existing;
        }
        const created: LogRow = {
          id: nextId('log'),
          orgId: args.create.orgId,
          productId: args.create.productId,
          firstEnrolledAt: args.create.firstEnrolledAt,
          optedOutAt: args.create.optedOutAt ?? null,
          reason: args.create.reason ?? null,
        };
        logs.push(created);
        return created;
      },
    },
  };

  const addProduct = (overrides: Partial<ProductRow> = {}) => {
    const row: ProductRow = {
      id: overrides.id ?? nextId('p'),
      userId: USER,
      sku: overrides.sku ?? 'NEW-SKU',
      asin: overrides.asin ?? 'B0TESTASIN',
      title: 'Test',
      imageUrl: null,
      availableQty: overrides.availableQty ?? 0,
      totalQty: overrides.totalQty ?? overrides.availableQty ?? 0,
    };
    products.push(row);
    return row;
  };

  return { prisma, products, selected, logs, addProduct };
}

function buildService(prisma: any) {
  const users = {
    getOrgMemberUserIds: jest.fn(async (orgId: string) => (orgId === ORG ? [USER] : [])),
  };
  return new RepricerService(
    prisma,
    users as any,
    {} as any,
    {} as any,
    { isConfigured: () => false } as any,
  );
}

describe('RepricerService auto-enrol once', () => {
  const OLD_ENV = process.env;
  beforeEach(() => {
    process.env = { ...OLD_ENV, REPRICER_AUTO_ENROLL_IN_STOCK: 'true' };
  });
  afterAll(() => {
    process.env = OLD_ENV;
  });

  it('enrols a new SKU once when it first has available stock', async () => {
    const store = makeStore();
    const product = store.addProduct({ sku: 'NEW-IN-STOCK', availableQty: 0, totalQty: 8 });
    const svc = buildService(store.prisma);

    const inboundOnly = await svc.autoEnrollNewInStockSkus(ORG);
    expect(inboundOnly.enrolled).toBe(0);
    expect(store.selected).toHaveLength(0);

    product.availableQty = 4;
    const first = await svc.autoEnrollNewInStockSkus(ORG);
    expect(first.enrolled).toBe(1);
    expect(store.selected).toHaveLength(1);
    expect(store.selected[0].ruleSetId).toBe(RULE.id);
    expect(store.logs).toHaveLength(1);
    expect(store.logs[0].productId).toBe(product.id);
    expect(store.logs[0].optedOutAt).toBeNull();

    const second = await svc.autoEnrollNewInStockSkus(ORG);
    expect(second.enrolled).toBe(0);
    expect(store.selected).toHaveLength(1);
    expect(store.logs).toHaveLength(1);
  });

  it('leaves a SKU unruled after the rule is removed, across repeated syncs', async () => {
    const store = makeStore();
    const product = store.addProduct({ sku: 'RULE-REMOVED', availableQty: 3, totalQty: 3 });
    const svc = buildService(store.prisma);

    await svc.autoEnrollNewInStockSkus(ORG);
    expect(store.selected[0].ruleSetId).toBe(RULE.id);

    await svc.clearSkuPricingRule(ORG, product.id);
    expect(store.selected[0].ruleSetId).toBeNull();
    expect(store.logs[0].reason).toBe('rule_removed');
    expect(store.logs[0].optedOutAt).toBeTruthy();

    await svc.autoEnrollNewInStockSkus(ORG);
    await svc.autoEnrollNewInStockSkus(ORG);
    expect(store.selected).toHaveLength(1);
    expect(store.selected[0].ruleSetId).toBeNull();
  });

  it('does not re-add a SKU after Remove from repricer when stock changes or returns', async () => {
    const store = makeStore();
    const product = store.addProduct({ sku: 'MQ-EPXP-ERJB', availableQty: 6, totalQty: 6 });
    const svc = buildService(store.prisma);

    await svc.autoEnrollNewInStockSkus(ORG);
    expect(store.selected).toHaveLength(1);

    await svc.unassignSkuFromPreset(ORG, product.id);
    expect(store.selected).toHaveLength(0);
    expect(store.logs[0].reason).toBe('removed_from_repricer');
    expect(store.logs[0].optedOutAt).toBeTruthy();

    product.availableQty = 2;
    await svc.autoEnrollNewInStockSkus(ORG);
    expect(store.selected).toHaveLength(0);

    product.availableQty = 0;
    await svc.autoEnrollNewInStockSkus(ORG);
    expect(store.selected).toHaveLength(0);

    product.availableQty = 5;
    await svc.autoEnrollNewInStockSkus(ORG);
    expect(store.selected).toHaveLength(0);
    expect(store.logs).toHaveLength(1);
  });

  it('lets a manual rule assignment put an opted-out SKU back and clears the opt-out', async () => {
    const store = makeStore();
    const product = store.addProduct({ sku: 'MANUAL-BACK', availableQty: 2, totalQty: 2 });
    const svc = buildService(store.prisma);

    await svc.autoEnrollNewInStockSkus(ORG);
    await svc.unassignSkuFromPreset(ORG, product.id);
    expect(store.selected).toHaveLength(0);
    expect(store.logs[0].optedOutAt).toBeTruthy();

    await svc.assignSkuToPreset(ORG, product.id, RULE.id);
    expect(store.selected).toHaveLength(1);
    expect(store.selected[0].ruleSetId).toBe(RULE.id);
    expect(store.logs[0].optedOutAt).toBeNull();
    expect(store.logs[0].reason).toBeNull();

    await svc.autoEnrollNewInStockSkus(ORG);
    expect(store.selected).toHaveLength(1);
    expect(store.selected[0].ruleSetId).toBe(RULE.id);
  });
});
