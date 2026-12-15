import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { UsersService } from '../users/users.service';
import {
  ORDERS_EXPORT_SUMMARY_MAX_ROWS,
  mapOrderItem,
  summariseBySku,
} from './orders-export.util';

export type OrdersExportOptions = {
  since: Date;
  until: Date;
  take: number;
  cursor: string | null;
  sku: string | null;
  asin: string | null;
};

const ITEM_SELECT = {
  id: true,
  orderDbId: true,
  orderId: true,
  orderItemId: true,
  marketplace: true,
  sku: true,
  asin: true,
  quantity: true,
  revenueTotal: true,
  shippingChargedTotal: true,
  taxChargedTotal: true,
  amazonFeesTotal: true,
  feesSource: true,
  settledReferralFeeTotal: true,
  settledFbaFeeTotal: true,
  settledDigitalServiceFeeTotal: true,
  cogsTotal: true,
  profit: true,
  rawResponse: true,
  orderDate: true,
  updatedAt: true,
  product: { select: { title: true } },
  order: {
    select: { amazonOrderStatus: true, rawResponse: true, updatedAt: true },
  },
} as const;

/**
 * READ-ONLY orders export for server-to-server review (GET /api/orders/export-api-key).
 * SELECT-only Prisma calls. Scoped to members of the given org (SELLERBUNKER_API_ORG_ID).
 * No SP-API calls, no writes. Raw payloads are read only for whitelisted non-PII fields.
 */
@Injectable()
export class OrdersExportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
  ) {}

  async exportForApiKey(orgId: string, opts: OrdersExportOptions) {
    const memberIds = await this.users.getOrgMemberUserIds(orgId);
    const userIds = memberIds.length ? memberIds : ['__none__'];
    const prisma = this.prisma as any;

    const where: any = {
      userId: { in: userIds },
      orderDate: { gte: opts.since, lte: opts.until },
      ...(opts.sku ? { sku: opts.sku } : {}),
      ...(opts.asin ? { asin: opts.asin } : {}),
    };

    const [totalItems, rows, summaryRows, accounts, latestItem] =
      await Promise.all([
        prisma.orderItem.count({ where }),
        prisma.orderItem.findMany({
          where,
          orderBy: [{ orderDate: 'desc' }, { id: 'desc' }],
          take: opts.take + 1,
          ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
          select: ITEM_SELECT,
        }),
        prisma.orderItem.findMany({
          where,
          orderBy: [{ orderDate: 'desc' }, { id: 'desc' }],
          take: ORDERS_EXPORT_SUMMARY_MAX_ROWS + 1,
          select: ITEM_SELECT,
        }),
        prisma.sellerAccount.findMany({
          where: { userId: { in: userIds } },
          select: {
            marketplace: true,
            ordersLastSyncedAt: true,
            isActive: true,
          },
        }),
        prisma.orderItem.findFirst({
          where: { userId: { in: userIds } },
          orderBy: { orderDate: 'desc' },
          select: { orderDate: true, updatedAt: true },
        }),
      ]);

    if (opts.cursor) {
      // Cursor must be one of this org's order items; otherwise refuse (no cross-org positioning).
      const cur = await prisma.orderItem.findFirst({
        where: { id: opts.cursor, userId: { in: userIds } },
        select: { id: true },
      });
      if (!cur) throw new BadRequestException('cursor is invalid');
    }

    const hasMore = (rows ?? []).length > opts.take;
    const pageRows = (rows ?? []).slice(0, opts.take);
    const nextCursor = hasMore
      ? String(pageRows[pageRows.length - 1].id)
      : null;

    const summaryTruncated =
      (summaryRows ?? []).length > ORDERS_EXPORT_SUMMARY_MAX_ROWS;
    const summaryItems = (summaryRows ?? [])
      .slice(0, ORDERS_EXPORT_SUMMARY_MAX_ROWS)
      .map((r: any) => mapOrderItem(r));
    const bySku = summariseBySku(summaryItems);
    const sales = summaryItems.filter((i: any) => i.countsAsSale);

    const syncTimes = (accounts ?? [])
      .map((a: any) =>
        a.ordersLastSyncedAt ? new Date(a.ordersLastSyncedAt) : null,
      )
      .filter(
        (d: Date | null): d is Date => d != null && !Number.isNaN(d.getTime()),
      );
    const lastSync = syncTimes.length
      ? new Date(Math.max(...syncTimes.map((d: Date) => d.getTime())))
      : null;

    return {
      generatedAt: new Date().toISOString(),
      readOnly: true,
      window: {
        since: opts.since.toISOString(),
        until: opts.until.toISOString(),
      },
      filters: { sku: opts.sku, asin: opts.asin },
      freshness: {
        ordersLastSyncedAt: lastSync ? lastSync.toISOString() : null,
        minutesSinceOrderSync: lastSync
          ? Math.round((Date.now() - lastSync.getTime()) / 60_000)
          : null,
        accounts: (accounts ?? []).map((a: any) => ({
          marketplace: a.marketplace,
          isActive: a.isActive,
          ordersLastSyncedAt: a.ordersLastSyncedAt
            ? new Date(a.ordersLastSyncedAt).toISOString()
            : null,
        })),
        latestOrderDate: latestItem?.orderDate
          ? new Date(latestItem.orderDate).toISOString()
          : null,
        latestOrderItemUpdatedAt: latestItem?.updatedAt
          ? new Date(latestItem.updatedAt).toISOString()
          : null,
      },
      summary: {
        truncated: summaryTruncated,
        lineItems: summaryItems.length,
        units: sales.reduce((n: number, i: any) => n + i.quantity, 0),
        orders: new Set(sales.map((i: any) => i.amazonOrderId)).size,
        revenue:
          Math.round(
            sales.reduce((n: number, i: any) => n + (i.revenue ?? 0), 0) * 100,
          ) / 100,
        excludedUnits: summaryItems
          .filter((i: any) => !i.countsAsSale)
          .reduce((n: number, i: any) => n + i.quantity, 0),
        bySku,
      },
      page: {
        take: opts.take,
        returned: pageRows.length,
        totalItems,
        nextCursor,
      },
      items: pageRows.map((r: any) => mapOrderItem(r)),
    };
  }
}
