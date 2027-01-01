import { RepricerService } from './repricer.service';
import {
  REPRICER_EXPORT_MAX_TAKE,
  deriveRepricerHoldReason,
  parseRepricerExportCursor,
  parseRepricerExportTake,
  repricerEngineSettingsForExport,
  smallestPriceMeeting,
  summarizeRepricerLogForExport,
} from './repricer-export.util';

const ORG = 'org-own';
const USER = 'user-own';

const WRITE_METHODS = new Set([
  'create',
  'createMany',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
  '$executeRaw',
  '$executeRawUnsafe',
  '$transaction',
]);

type Calls = Array<{ model: string; method: string; args: any }>;

/**
 * Prisma double. `handlers[model.method]` overrides results; defaults are empty reads.
 * When `forbidWrites` is set, any write method throws (proves the export is SELECT-only).
 */
function makePrisma(
  handlers: Record<string, (args: any) => any>,
  calls: Calls,
  forbidWrites: boolean,
) {
  const defaults: Record<string, any> = {
    findMany: [],
    findFirst: null,
    findUnique: null,
    count: 0,
    groupBy: [],
    create: { id: 'log-new' },
    update: {},
    deleteMany: { count: 0 },
  };
  const call = (model: string, method: string, args: any) => {
    calls.push({ model, method, args });
    if (forbidWrites && WRITE_METHODS.has(method)) {
      throw new Error(`write attempted: ${model}.${method}`);
    }
    const h = handlers[`${model}.${method}`];
    return Promise.resolve(h ? h(args) : (defaults[method] ?? null));
  };
  return new Proxy(
    {},
    {
      get(_t, model: string) {
        if (model.startsWith('$')) return (args: any) => call('$', model, args);
        return new Proxy(
          {},
          {
            get: (_t2, method: string) => (args: any) =>
              call(model, method, args),
          },
        );
      },
    },
  );
}

function noAmazonCalls() {
  return new Proxy(
    {},
    {
      get(_t, name: string) {
        return () => {
          throw new Error(`SP-API call attempted: ${name}`);
        };
      },
    },
  );
}

function makeAmazonService(calls: string[]) {
  return {
    getLatestFinancesFeeSnapshotsForProducts: jest.fn(async () => new Map()),
    repricerAmazonFeePerUnitFromProduct: jest.fn(() => null),
    resolveOrgAmazonFeeVatPolicy: jest.fn(async () => ({
      includeFeeVat: false,
      vatRatePct: 20,
    })),
    getOrgAmazonSpApiListingContext: jest.fn(async () => {
      calls.push('getOrgAmazonSpApiListingContext');
      throw new Error('no creds in test');
    }),
  };
}

const preset = {
  id: 'rs-1',
  orgId: ORG,
  name: '15% 6 months',
  isActive: true,
  rule1Label: 'main',
  rule1PriceReference: 'buy_box',
  rule1MinProfit: null,
  rule1MaxProfit: null,
  rule1MinListPrice: null,
  rule1MaxListPrice: null,
  rule1MinRoiPct: '15',
  rule1MaxRoiPct: '50',
  rule1EndsAt: null,
  rule1Strategy: '',
  rule1BeatType: null,
  rule1BeatValue: null,
  rule1OnlyWhenBuyBoxFba: false,
  rule1IgnoreAmazon: true,
  rule1IgnoreFbm: false,
  rule1IgnoreSellerViewsEnabled: false,
  rule1IgnoreSellerViewsBelow: null,
  rule1IgnoreSellerIds: null,
  rule1MinSellerFeedbackPct: null,
  rule1CooldownMinutes: null,
  rule1SmartDelayEnabled: true,
  rule2Label: 'later',
  rule2PriceReference: 'best_offer',
  rule2MinProfit: null,
  rule2MaxProfit: null,
  rule2MinListPrice: '21.5',
  rule2MaxListPrice: null,
  rule2MinRoiPct: '10',
  rule2MaxRoiPct: null,
  rule2EndsAt: null,
  rule2Strategy: 'match_buy_box',
  rule2BeatType: null,
  rule2BeatValue: null,
  rule2OnlyWhenBuyBoxFba: false,
  rule2IgnoreAmazon: true,
  rule2IgnoreFbm: false,
  rule2IgnoreSellerViewsEnabled: false,
  rule2IgnoreSellerViewsBelow: null,
  rule2IgnoreSellerIds: null,
  rule2MinSellerFeedbackPct: null,
  rule2CooldownMinutes: null,
  rule2SmartDelayEnabled: true,
  chainAfterDays: 180,
  followUpRuleSetId: null,
  updatedAt: new Date('2026-11-01T00:00:00Z'),
};

function product(overrides: Record<string, any> = {}) {
  return {
    id: 'p-1',
    userId: USER,
    sku: 'FD-5BEX-U56M',
    asin: 'B072SY5JHQ',
    title: 'Test item',
    productType: 'HEALTH',
    costOfGoods: '19.90',
    estimatedAmazonFeePerUnit: '5.97',
    estimatedReferralFeePerUnit: '3.00',
    estimatedFbaFeePerUnit: '2.85',
    estimatedDigitalServiceFeePerUnit: null,
    estimatedAmazonFeeUpdatedAt: null,
    currentListedPrice: '25.00',
    currentListedPriceUpdatedAt: null,
    hypotheticalListPrice: null,
    hypotheticalListPriceUpdatedAt: null,
    feeEstimateRawJson: null,
    inventory: { totalQty: 5, availableQty: 5, inboundQty: 0, reservedQty: 0 },
    ...overrides,
  };
}

function selectedRow(p: any, minListPrice: string | null = null) {
  return {
    id: `sel-${p.id}-0000`,
    orgId: ORG,
    productId: p.id,
    enabled: true,
    ruleSetId: preset.id,
    previousRuleSetId: null as string | null,
    priceWalkUpAt: null,
    minListPrice,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    updatedAt: new Date('2026-11-01T00:00:00Z'),
    product: p,
    ruleSet: preset,
  };
}

function buildService(prisma: any, amazonCalls: string[]) {
  const users = {
    getOrgMemberUserIds: jest.fn(async (orgId: string) =>
      orgId === ORG ? [USER] : [],
    ),
  };
  return new RepricerService(
    prisma,
    users as any,
    noAmazonCalls() as any,
    makeAmazonService(amazonCalls) as any,
    {
      isConfigured: () => false,
      fetchProduct: () => {
        throw new Error('Keepa call attempted');
      },
    } as any,
  );
}

/** Run the real engine (dry-run, no creds) and return the nextPrice it logged for the SKU. */
async function engineNextPrice(
  p: any,
  minListPrice: string | null = null,
): Promise<number | null> {
  const calls: Calls = [];
  let logged: any = null;
  const prisma = makePrisma(
    {
      'repricerSelectedSku.findMany': () => [selectedRow(p, minListPrice)],
      'repricerRuleSet.findFirst': () => preset,
      'repricerLog.create': (args) => {
        logged = args.data;
        return { id: 'log-new' };
      },
    },
    calls,
    false,
  );
  const svc = buildService(prisma, []);
  const prev = process.env.REPRICER_SIMULATE_PRICE_UPDATE;
  delete process.env.REPRICER_SIMULATE_PRICE_UPDATE;
  await svc.runEngineForOrg(ORG, { dryRun: true });
  if (prev != null) process.env.REPRICER_SIMULATE_PRICE_UPDATE = prev;
  return logged?.nextPrice != null
    ? Number(logged.nextPrice)
    : Number(logged?.prevPrice ?? NaN);
}

async function exportFor(
  rows: any[],
  extra: Record<string, (a: any) => any> = {},
  take = 100,
) {
  const calls: Calls = [];
  const amazonCalls: string[] = [];
  const prisma = makePrisma(
    {
      'repricerSelectedSku.findMany': (args) => rows.slice(0, args.take),
      'repricerSelectedSku.count': () => rows.length,
      'repricerRuleSet.findMany': () => [preset],
      'repricerSelectedSku.groupBy': () => [
        { ruleSetId: preset.id, _count: { _all: rows.length } },
      ],
      'organization.findUnique': () => ({
        repricerLastEngineAt: new Date('2026-12-02T17:00:00Z'),
        vatRegistrationType: 'VAT_STANDARD',
        vatEffectiveDate: null,
        vatRatePct: '20',
        vatFlatRatePct: null,
        vatCostsIncludeVat: true,
      }),
      ...extra,
    },
    calls,
    true,
  );
  const svc = buildService(prisma, amazonCalls);
  const out = await svc.exportForApiKey(ORG, { take });
  return { out, calls, amazonCalls };
}

describe('repricer export utils', () => {
  it('clamps take and validates cursor', () => {
    expect(parseRepricerExportTake(undefined)).toBe(100);
    expect(parseRepricerExportTake('0')).toBe(1);
    expect(parseRepricerExportTake('99999')).toBe(REPRICER_EXPORT_MAX_TAKE);
    expect(parseRepricerExportTake('abc')).toBe(100);
    expect(
      parseRepricerExportCursor('01df2e07-c6f3-4cd9-909d-9328a922239e'),
    ).toBe('01df2e07-c6f3-4cd9-909d-9328a922239e');
    expect(parseRepricerExportCursor("x'; drop table")).toBeNull();
  });

  it('flattens a log row and derives hold reasons', () => {
    const row = {
      kind: 'decision',
      message: 'Leaving price unchanged.',
      prevPrice: '29.00',
      nextPrice: null,
      createdAt: new Date('2026-12-01T10:00:00Z'),
      lastCheckedAt: new Date('2026-12-02T17:00:00Z'),
      context: {
        dryRun: false,
        strategy: 'beat_buy_box',
        priceReference: 'buy_box',
        buyBoxPrice: null,
        bestOfferPrice: 31.5,
        refPrice: null,
        skipNoBuyBox: true,
        usedOffers: false,
        unchangedReason: 'no_buy_box',
        someInternalBlob: { big: true },
      },
    };
    const s = summarizeRepricerLogForExport(row)!;
    expect(s.at).toBe('2026-12-02T17:00:00.000Z');
    expect(s.lowestCompetitorPrice).toBe(31.5);
    expect(s.holdReason).toBe('no_buy_box');
    expect((s as any).someInternalBlob).toBeUndefined();
    expect(
      deriveRepricerHoldReason({
        kind: 'decision',
        message: 'x',
        nextPrice: '30.00',
      }),
    ).toBeNull();
    expect(
      deriveRepricerHoldReason({
        kind: 'decision',
        message:
          'No change: no eligible competitor offers after filters (FBM/Amazon/seller rules).',
      }),
    ).toBe('no_eligible_competitors');
    expect(
      deriveRepricerHoldReason({ kind: 'error', message: 'LIVE: failed' }),
    ).toBe('error');
  });

  it('finds the smallest penny price meeting a constraint', () => {
    const meets = (p: number) => p - 0.15 * p - 2.9 - 19.9 >= 19.9 * 0.15;
    const p = smallestPriceMeeting(10, null, 19.9, meets);
    expect(meets(p)).toBe(true);
    expect(meets(Math.round(p * 100 - 1) / 100)).toBe(false);
  });

  it('reports engine switches without secrets', () => {
    const e = repricerEngineSettingsForExport({
      REPRICER_DRY_RUN: 'true',
      SELLERBUNKER_API_KEY: 'secret',
    });
    expect(e.liveAmazonUpdates).toBe(false);
    expect(JSON.stringify(e)).not.toContain('secret');
  });
});

describe('RepricerService.exportForApiKey', () => {
  const OLD_ENV = process.env;
  beforeEach(() => {
    process.env = {
      ...OLD_ENV,
      SELLERBUNKER_API_KEY: 'super-secret-key',
      KEEPA_API_KEY: 'keepa-secret',
    };
  });
  afterAll(() => {
    process.env = OLD_ENV;
  });

  it('is read-only, org-scoped, and makes no Amazon calls', async () => {
    const { out, calls, amazonCalls } = await exportFor([
      selectedRow(product()),
    ]);
    expect(amazonCalls).toEqual([]);
    const methods = calls.map((c) => `${c.model}.${c.method}`);
    for (const m of methods) {
      expect(m).toMatch(/\.(findMany|findUnique|findFirst|count|groupBy)$/);
    }
    const userScoped = new Set([
      'inventoryByMarketplace',
      'sellerAccount',
      'fbaInventoryPlanningRow',
      'fbaCustomerReturn',
      'shipment',
    ]);
    for (const c of calls) {
      if (c.model === 'organization') expect(c.args.where.id).toBe(ORG);
      else if (c.model === 'orgAmazonHealth') expect(c.args.where.orgId).toBe(ORG);
      else if (userScoped.has(c.model)) expect(c.args.where.userId.in).toEqual([USER]);
      else expect(c.args.where.orgId).toBe(ORG);
    }
    const sel = calls.find(
      (c) => c.model === 'repricerSelectedSku' && c.method === 'findMany',
    )!;
    expect(sel.args.where.product.userId.in).toEqual([USER]);
    const json = JSON.stringify(out);
    expect(json).not.toContain('super-secret-key');
    expect(json).not.toContain('keepa-secret');
    expect(out.readOnly).toBe(true);
    expect(out.vat.vatRegistrationType).toBe('VAT_STANDARD');
    expect(out.ruleLibrary.presets[0].rule2.minListPrice).toBe(21.5);
    expect(out.ruleLibrary.presets[0].chainAfterDays).toBe(180);
    expect(out.engine.chainExecuted).toBe(false);
    expect(out.skus[0].smart.enabled).toBe(false);
    expect(out.skus[0].smart.previousRuleSetId).toBeNull();
    expect(out.skus[0].smart.snapshot).toBeNull();
    expect(out.health).toEqual({
      ordersLastSyncedAt: null,
      lastSpApiError: null,
      lastSuccessfulPricePushAt: null,
    });
    expect(out.skus[0].stock!.unfulfillableQty).toBe(0);
    expect(out.stockProblems.unfulfillableQty).toBe(0);
    expect(out.skus[0].bounds.protectedFloor).toEqual(expect.any(Number));
    expect(out.ruleLibrary.presets[0].minProfitBuffer).toBeNull();
  });

  it('paginates with take+1 and returns nextCursor', async () => {
    const rows = [1, 2, 3].map((i) =>
      selectedRow(product({ id: `p-${i}`, sku: `SKU-${i}` })),
    );
    const { out } = await exportFor(rows, {}, 2);
    expect(out.skus.map((s: any) => s.sku)).toEqual(['SKU-1', 'SKU-2']);
    expect(out.page.nextCursor).toBe(rows[1].id);
    expect(out.page.totalSelected).toBe(3);
  });

  it('includes the latest log and hold reason per SKU', async () => {
    const p = product();
    const { out } = await exportFor([selectedRow(p)], {
      'repricerLog.findMany': (args) =>
        args.where.nextPrice
          ? [
              {
                productId: p.id,
                prevPrice: '31.00',
                nextPrice: '29.00',
                createdAt: new Date('2026-11-30T09:00:00Z'),
                kind: 'decision',
              },
            ]
          : [
              {
                productId: p.id,
                kind: 'decision',
                message:
                  'No change: smart delay holding price drop (3m of 10m).',
                prevPrice: '29.00',
                nextPrice: null,
                createdAt: new Date('2026-12-02T17:00:00Z'),
                lastCheckedAt: null,
                context: {
                  buyBoxPrice: 28.5,
                  bestOfferPrice: 28.5,
                  refPrice: 28.5,
                  skipNoBuyBox: true,
                },
              },
            ],
    });
    const s = out.skus[0];
    expect(s.latestLog!.buyBoxPrice).toBe(28.5);
    expect(s.latestLog!.holdReason).toBe('smart_delay');
    expect(s.lastPriceChange!.nextPrice).toBe(29);
    expect(s.stock!.availableQty).toBe(5);
    expect(s.cogs).toBe(19.9);
  });

  it('includes unfulfillable qty and sanitised health without secrets', async () => {
    const p = product();
    const { out } = await exportFor([selectedRow(p)], {
      'inventoryByMarketplace.findMany': () => [
        {
          productId: p.id,
          marketplaceId: 'A1F83G8C2ARO7P',
          product: { sku: p.sku },
          unfulfillableQty: 2,
          researchingQty: 1,
          expiredQty: 0,
          fulfillableQty: 3,
          warehouseDamagedQty: 0,
          listingStatus: 'BUYABLE',
          listingHasOffer: true,
          rawJson: {
            inventoryDetails: {
              unfulfillableQuantity: { customerDamagedQuantity: 2 },
            },
          },
        },
      ],
      'orgAmazonHealth.findUnique': () => ({
        lastSpApiError: 'The LWA secret token you provided has expired.',
        lastSpApiErrorAt: new Date('2027-01-01T02:11:00Z'),
        lastSuccessfulPricePushAt: null,
        ordersLastSyncedAt: new Date('2026-12-31T02:00:00Z'),
      }),
    });
    expect(out.skus[0].stock!.unfulfillableQty).toBe(2);
    expect(out.skus[0].stock!.unfulfillableReason).toMatch(/customer damaged 2/);
    expect(out.stockProblems.unfulfillableQty).toBe(2);
    expect(out.health.lastSpApiError?.message).toMatch(/LWA secret token/);
    expect(JSON.stringify(out)).not.toContain('super-secret-key');
    expect(out.readOnly).toBe(true);
  });

  it('counts unfulfillable stock for SKUs that are not in the repricer list', async () => {
    const enrolled = product();
    const { out } = await exportFor([selectedRow(enrolled)], {
      'inventoryByMarketplace.findMany': () => [
        {
          productId: 'p-unenrolled',
          marketplaceId: 'A1F83G8C2ARO7P',
          updatedAt: new Date('2027-01-01T17:18:00Z'),
          unfulfillableQty: 10,
          researchingQty: 0,
          expiredQty: 0,
          fulfillableQty: 0,
          warehouseDamagedQty: 0,
          customerDamagedQty: 0,
          carrierDamagedQty: 0,
          defectiveQty: 0,
          distributorDamagedQty: 0,
          listingStatus: 'BUYABLE',
          listingHasOffer: true,
          rawJson: {
            sellerSku: 'WG-FSVU-P85J',
            inventoryDetails: {
              unfulfillableQuantity: {
                defectiveQuantity: 10,
                totalUnfulfillableQuantity: 10,
              },
            },
          },
          product: { sku: 'WG-FSVU-P85J' },
        },
      ],
    });
    expect(out.skus.map((s: any) => s.sku)).toEqual([enrolled.sku]);
    expect(out.stockProblems.unfulfillableQty).toBe(10);
    expect(JSON.stringify(out)).not.toMatch(/buyer|address|email/i);
  });

  it('dedupes inbound shipment lines and ignores old closed receipts', async () => {
    const { out } = await exportFor([selectedRow(product())], {
      'shipment.findMany': () => [
        {
          shipmentId: 'FBA15MZKR2TB',
          shipmentStatus: 'CHECKED_IN',
          deliveryDate: new Date('2026-12-05T23:59:00Z'),
          lastUpdatedDate: new Date('2026-11-27T15:59:23Z'),
          updatedAt: new Date('2027-01-01T04:19:47Z'),
          itemLines: [
            {
              sellerSku: 'WG-FSVU-P85J',
              fnsku: 'X002G35AON',
              quantityShipped: 10,
              quantityReceived: 0,
              quantityDamaged: 0,
            },
          ],
        },
        {
          shipmentId: 'FBA15MZKR2TB',
          shipmentStatus: 'CHECKED_IN',
          deliveryDate: new Date('2026-12-05T23:59:00Z'),
          lastUpdatedDate: new Date('2026-11-27T15:59:23Z'),
          updatedAt: new Date('2027-01-01T16:18:02Z'),
          itemLines: [
            {
              sellerSku: 'WG-FSVU-P85J',
              fnsku: 'X002G35AON',
              quantityShipped: 10,
              quantityReceived: 10,
              quantityDamaged: 0,
            },
          ],
        },
        {
          shipmentId: 'FBA-OLD-CLOSED',
          shipmentStatus: 'CLOSED',
          deliveryDate: new Date('2026-09-01T00:00:00Z'),
          lastUpdatedDate: new Date('2026-09-10T00:00:00Z'),
          updatedAt: new Date('2026-09-10T00:00:00Z'),
          itemLines: [
            {
              sellerSku: 'SKU-OLD',
              fnsku: 'XOLD',
              quantityShipped: 4,
              quantityReceived: 4,
              quantityDamaged: 0,
            },
          ],
        },
      ],
    });
    expect(out.stockProblems.inboundProblemCount).toBe(0);
  });

  it('flags missing / suspicious COGS like the engine', async () => {
    const { out } = await exportFor([
      selectedRow(product({ id: 'p-a', costOfGoods: null })),
      selectedRow(product({ id: 'p-b', costOfGoods: '0.01' })),
    ]);
    expect(out.skus[0].bounds.status).toBe('missing_cogs');
    expect(out.skus[1].bounds.status).toBe('suspicious_cogs');
  });

  it('floor matches what the engine would set (ROI floor)', async () => {
    const p = product({ currentListedPrice: '25.00' });
    const engine = await engineNextPrice(p);
    const { out } = await exportFor([selectedRow(p)]);
    expect(out.skus[0].bounds.status).toBe('ok');
    const effective = Math.max(
      out.skus[0].bounds.floor ?? 0,
      out.skus[0].bounds.protectedFloor ?? 0,
    );
    expect(effective).toBe(engine);
  });

  it('floor matches the engine when the SKU min list price is higher', async () => {
    const p = product({ currentListedPrice: '25.00' });
    const engine = await engineNextPrice(p, '35.00');
    const { out } = await exportFor([selectedRow(p, '35.00')]);
    expect(out.skus[0].bounds.floor).toBe(35);
    expect(out.skus[0].bounds.skuMinListPrice).toBe(35);
    const effective = Math.max(
      out.skus[0].bounds.floor ?? 0,
      out.skus[0].bounds.protectedFloor ?? 0,
    );
    expect(effective).toBe(engine);
  });

  it('reports invalid_bounds when the SKU min is above the max-ROI ceiling', async () => {
    const { out } = await exportFor([selectedRow(product(), '40.00')]);
    expect(out.skus[0].bounds.status).toBe('invalid_bounds');
    expect(out.skus[0].bounds.floor).toBeNull();
  });

  it('ceiling is the max-ROI bound (engine may not reach it in one tick because of the 3% max drop)', async () => {
    const p = product({ currentListedPrice: '100.00' });
    const { out } = await exportFor([selectedRow(p)]);
    const ceiling = out.skus[0].bounds.ceiling;
    expect(ceiling).toBeGreaterThan(30);
    expect(ceiling).toBeLessThan(40);
    const engine = await engineNextPrice(p);
    // Protection caps a drop at 3%, so one tick steps toward the ceiling rather than jumping to it.
    expect(engine).toBeGreaterThan(ceiling);
    expect(engine).toBeLessThanOrEqual(100);
  });

  it('reports Smart Repricing as on and includes the stored snapshot and protected floor', async () => {
    const p = product();
    const smartPreset = {
      ...preset,
      rule1Strategy: 'smart_repricing',
      minProfitBuffer: '2',
      smartStepUpPct: '3',
      smartMaxDropPct: '3',
    };
    const row = selectedRow(p);
    row.previousRuleSetId = 'rs-old';
    const { out } = await exportFor([row], {
      'repricerRuleSet.findMany': () => [smartPreset],
      'repricerMarketSnapshot.findMany': () => [
        {
          productId: p.id,
          estMonthlySales: 40,
          fbaOfferCount: 2,
          offersWithin5Pct: 1,
          buyBoxPrice: '29.00',
          keepaAvg90Price: '39.29',
          ourBuyBoxShare30d: '0.8',
          ourStock: 5,
          ourUnitsSold30d: 12,
          refreshedAt: new Date('2026-12-06T12:00:00Z'),
        },
      ],
      'repricerLog.findMany': (args: any) =>
        args.where.nextPrice
          ? []
          : [
              {
                productId: p.id,
                kind: 'decision',
                message: 'Leaving price unchanged.',
                prevPrice: '29.00',
                nextPrice: null,
                createdAt: new Date('2026-12-06T16:00:00Z'),
                lastCheckedAt: null,
                context: { gateReason: 'A_step_up', skipNoBuyBox: false },
              },
            ],
    });
    expect(out.skus[0].smart.enabled).toBe(true);
    expect(out.skus[0].smart.previousRuleSetId).toBe('rs-old');
    expect(out.skus[0].smart.lastDecisionReason).toBe('A_step_up');
    expect(out.skus[0].smart.protectedFloor).toEqual(
      out.skus[0].bounds.protectedFloor,
    );
    expect(out.skus[0].smart.snapshot.keepaAvg90Price).toBe(39.29);
    expect(out.skus[0].smart.snapshot.fbaOfferCount).toBe(2);
  });
});
