import { StockAlertsService } from './stock-alerts.service';

describe('StockAlertsService health recording', () => {
  function makeService() {
    const health: any = {
      lastSpApiErrorStatus: 403,
      lastSpApiErrorAt: new Date('2027-01-01T10:00:00Z'),
      lastSuccessfulSpApiAt: new Date('2027-01-01T09:00:00Z'),
    };
    const prisma = {
      orgAmazonHealth: {
        findUnique: jest.fn(async () => health),
        upsert: jest.fn(async ({ update, create }: any) => {
          Object.assign(health, update ?? create);
          return health;
        }),
      },
      sellerAccount: {
        findMany: jest.fn(async () => []),
        findFirst: jest.fn(async () => ({ ordersLastSyncedAt: new Date('2027-01-01T16:00:00Z') })),
      },
      orgNotificationPreference: {
        findUnique: jest.fn(async () => null),
      },
    };
    const users = { getOrgMemberUserIds: jest.fn(async () => ['user-1']) };
    const amazon = { ensureRecentOrdersSyncedForOrg: jest.fn(async () => undefined) };
    const svc = new StockAlertsService(
      prisma as any,
      users as any,
      { notifyOrg: jest.fn() } as any,
      amazon as any,
    );
    return { svc, prisma, amazon, health };
  }

  it('stores a sanitised order-sync error that is not only 401/403', async () => {
    const { svc, health } = makeService();
    await svc.noteOrderSyncError(
      'org-1',
      'SP-API request failed: GET /orders/v0/orders (400) refresh_token=Atzr|secret',
    );
    expect(health.lastSpApiErrorStatus).toBe(400);
    expect(health.lastSpApiError).toMatch(/orders\/v0\/orders/);
    expect(health.lastSpApiError).not.toMatch(/Atzr\|/);
  });

  it('recovers order sync after a later successful Amazon call', async () => {
    const { svc, amazon } = makeService();
    await svc.noteSpApiResult('org-1', 200, '');
    expect(amazon.ensureRecentOrdersSyncedForOrg).toHaveBeenCalledWith('org-1');
  });
});
