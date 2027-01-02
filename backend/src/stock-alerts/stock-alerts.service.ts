import { Inject, Injectable, Logger, OnModuleInit, Optional, forwardRef } from '@nestjs/common';
import { AmazonService } from '../amazon/amazon.service';
import { AmazonSpApiClient, SpApiCredentials } from '../amazon/sp-api.client';
import { SpApiHealthSink } from '../amazon/sp-api-health.sink';
import { PrismaService } from '../prisma/prisma.service';
import { PushService } from '../push/push.service';
import { UsersService } from '../users/users.service';
import {
  HEALTH_ALERT_COOLDOWN_MS,
  evaluateAmazonHealth,
  healthPushBody,
  isExpectedInboundTransportDenied,
  sanitizeSpApiErrorMessage,
} from './stock-alert-health.util';
import {
  RESEARCHING_CLAIM_REMINDER_DAYS,
  decideStockAlertIncrease,
  type StockAlertCursorLike,
} from './stock-alert-increase.util';
import {
  agedSurchargeQty,
  approachingAgedQty,
  expiringWithinDays,
  parseCustomerReturnsReport,
  parseInventoryPlanningReport,
} from './stock-alert-reports.util';
import { listingLooksStranded } from './listing-status.util';
import {
  formatUnfulfillableReasons,
  isUnsellableReturnDisposition,
  parseUnfulfillableBreakdown,
} from './unfulfillable-reason.util';
import {
  unfulfillableBannerHidden,
  unfulfillableBannerSnoozeUntil,
} from './unfulfillable-banner-snooze.util';

const LATE_INBOUND_STATUSES = ['IN_TRANSIT', 'DELIVERED', 'CHECKED_IN', 'RECEIVING'];
const CLOSED_STATUSES = ['CLOSED'];
const CLOSED_SHORT_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const LOST_REIMBURSEMENT_REASONS = [
  'lost_warehouse',
  'damaged_warehouse',
  'lost_inbound',
  'damaged_inbound',
];

export type NotificationPrefs = {
  unfulfillableStock: boolean;
  researchingStock: boolean;
  inboundShipment: boolean;
  strandedListing: boolean;
  unsellableReturn: boolean;
  expiringStock: boolean;
  agedInventory: boolean;
  lostDamagedReimbursement: boolean;
  amazonHealth: boolean;
};

const DEFAULT_PREFS: NotificationPrefs = {
  unfulfillableStock: true,
  researchingStock: true,
  inboundShipment: true,
  strandedListing: true,
  unsellableReturn: true,
  expiringStock: true,
  agedInventory: true,
  lostDamagedReimbursement: true,
  amazonHealth: true,
};

@Injectable()
export class StockAlertsService implements OnModuleInit {
  private readonly logger = new Logger(StockAlertsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly push: PushService,
    @Optional() @Inject(forwardRef(() => AmazonService))
    private readonly amazon?: AmazonService,
    @Optional() private readonly spApi?: AmazonSpApiClient,
    @Optional() private readonly healthSink?: SpApiHealthSink,
  ) {}

  onModuleInit(): void {
    this.healthSink?.setHandler((orgId, status, message) =>
      this.noteSpApiResult(orgId, status, message),
    );
  }

  async getPreferences(orgId: string): Promise<NotificationPrefs> {
    const row = await this.prisma.orgNotificationPreference.findUnique({
      where: { orgId },
    });
    if (!row) return { ...DEFAULT_PREFS };
    return {
      unfulfillableStock: row.unfulfillableStock,
      researchingStock: row.researchingStock,
      inboundShipment: row.inboundShipment,
      strandedListing: row.strandedListing,
      unsellableReturn: row.unsellableReturn,
      expiringStock: row.expiringStock,
      agedInventory: row.agedInventory,
      lostDamagedReimbursement: row.lostDamagedReimbursement,
      amazonHealth: row.amazonHealth,
    };
  }

  async updatePreferences(orgId: string, patch: Partial<NotificationPrefs>): Promise<NotificationPrefs> {
    const current = await this.getPreferences(orgId);
    const next = { ...current, ...patch };
    await this.prisma.orgNotificationPreference.upsert({
      where: { orgId },
      create: { orgId, ...next },
      update: next,
    });
    return next;
  }

  async dashboardSummary(orgId: string) {
    const health = await this.readHealthSnapshot(orgId);
    const slices = await this.loadInventorySlices(orgId);
    const snoozes = await this.prisma.stockAlertCursor.findMany({
      where: { orgId, kind: 'unfulfillable' },
      select: { subjectKey: true, bannerSnoozedUntil: true, bannerSnoozedQty: true },
    });
    const snoozeByKey = new Map(snoozes.map((row) => [row.subjectKey, row]));
    const unfulfillable = slices
      .filter((slice) => slice.unfulfillableQty > 0)
      .map((slice) => ({
        sku: slice.sku,
        asin: slice.asin,
        title: slice.title,
        imageUrl: slice.imageUrl,
        marketplaceId: slice.marketplaceId,
        unfulfillableQty: slice.unfulfillableQty,
        reason: slice.reason,
        stockCostAtRisk: slice.cost != null ? round2(slice.cost * slice.unfulfillableQty) : null,
        resaleValueAtRisk: slice.price != null ? round2(slice.price * slice.unfulfillableQty) : null,
      }));
    const researching = slices
      .filter((slice) => slice.researchingQty > 0)
      .map((slice) => ({
        sku: slice.sku,
        asin: slice.asin,
        title: slice.title,
        marketplaceId: slice.marketplaceId,
        researchingQty: slice.researchingQty,
      }));
    const stranded = slices
      .filter((slice) =>
        listingLooksStranded({
          fulfillableQty: slice.fulfillableQty,
          listingStatus: slice.listingStatus,
          listingHasOffer: slice.listingHasOffer,
        }),
      )
      .map((slice) => ({
        sku: slice.sku,
        asin: slice.asin,
        title: slice.title,
        marketplaceId: slice.marketplaceId,
        fulfillableQty: slice.fulfillableQty,
        listingStatus: slice.listingStatus,
      }));
    const expired = slices
      .filter((slice) => slice.expiredQty > 0)
      .map((slice) => ({
        sku: slice.sku,
        asin: slice.asin,
        title: slice.title,
        marketplaceId: slice.marketplaceId,
        expiredQty: slice.expiredQty,
      }));
    const lostDamaged = slices
      .filter((slice) => slice.researchingQty + slice.warehouseDamagedQty > 0)
      .map((slice) => ({
        sku: slice.sku,
        asin: slice.asin,
        title: slice.title,
        marketplaceId: slice.marketplaceId,
        qty: slice.researchingQty + slice.warehouseDamagedQty,
      }));

    const userIds = await this.orgUserIds(orgId);
    const inbound = userIds.length ? await this.listInboundProblems(userIds) : [];
    const returns = userIds.length
      ? (
          await this.prisma.fbaCustomerReturn.findMany({
            where: { userId: { in: userIds } },
            select: { sku: true, asin: true, quantity: true, detailedDisposition: true, disposition: true },
          })
        )
          .filter((row) => isUnsellableReturnDisposition(row.detailedDisposition || row.disposition))
          .map((row) => ({
            sku: row.sku,
            asin: row.asin,
            quantity: row.quantity,
            disposition: row.detailedDisposition || row.disposition,
          }))
      : [];
    const planning = userIds.length
      ? await this.prisma.fbaInventoryPlanningRow.findMany({
          where: { userId: { in: userIds } },
        })
      : [];
    const now = new Date();
    const aged = planning
      .filter((row) => approachingAgedQty(row) + agedSurchargeQty(row) > 0)
      .map((row) => ({
        sku: row.sku,
        asin: row.asin,
        marketplaceId: row.marketplaceId,
        approachingQty: approachingAgedQty(row),
        agedQty: agedSurchargeQty(row),
      }));
    const expiring = planning
      .filter((row) => expiringWithinDays(row.expirationDate, now, 60))
      .map((row) => ({
        sku: row.sku,
        asin: row.asin,
        marketplaceId: row.marketplaceId,
        expirationDate: row.expirationDate,
        availableQty: row.availableQty,
      }));

    const unfulfillableBanner = unfulfillable.filter((row) => {
      const snooze = snoozeByKey.get(`${row.sku}|${row.marketplaceId}`);
      return !unfulfillableBannerHidden({
        currentQty: row.unfulfillableQty,
        snoozedUntil: snooze?.bannerSnoozedUntil,
        snoozedQty: snooze?.bannerSnoozedQty,
      });
    });

    return {
      health,
      unfulfillable,
      unfulfillableBanner,
      researching,
      stranded,
      expired,
      lostDamaged,
      inbound,
      returns,
      aged,
      expiring,
    };
  }

  /** Hide the dashboard banner for a week after a case is opened. It returns only if the unit is still unfulfillable. */
  async snoozeUnfulfillableBanner(orgId: string) {
    const slices = await this.loadInventorySlices(orgId);
    const until = unfulfillableBannerSnoozeUntil();
    const open = slices.filter((slice) => slice.unfulfillableQty > 0);
    for (const slice of open) {
      const subjectKey = `${slice.sku}|${slice.marketplaceId}`;
      await this.prisma.stockAlertCursor.upsert({
        where: {
          orgId_kind_subjectKey: { orgId, kind: 'unfulfillable', subjectKey },
        },
        create: {
          orgId,
          kind: 'unfulfillable',
          subjectKey,
          lastQty: slice.unfulfillableQty,
          bannerSnoozedUntil: until,
          bannerSnoozedQty: slice.unfulfillableQty,
        },
        update: {
          bannerSnoozedUntil: until,
          bannerSnoozedQty: slice.unfulfillableQty,
        },
      });
    }
    return { snoozed: open.length, until: until.toISOString() };
  }

  async noteSpApiResult(orgId: string | null | undefined, status: number, rawMessage: string): Promise<void> {
    if (!orgId) return;
    const now = new Date();
    if (status >= 200 && status < 300) {
      await this.prisma.orgAmazonHealth.upsert({
        where: { orgId },
        create: { orgId, lastSuccessfulSpApiAt: now, bannerActive: false, bannerReason: null },
        update: { lastSuccessfulSpApiAt: now },
      });
      await this.refreshHealthBanner(orgId);
      return;
    }
    if (status !== 401 && status !== 403) return;
    if (isExpectedInboundTransportDenied(status, rawMessage)) return;
    const message = sanitizeSpApiErrorMessage(rawMessage);
    await this.prisma.orgAmazonHealth.upsert({
      where: { orgId },
      create: {
        orgId,
        lastSpApiError: message,
        lastSpApiErrorAt: now,
        lastSpApiErrorStatus: status,
      },
      update: {
        lastSpApiError: message,
        lastSpApiErrorAt: now,
        lastSpApiErrorStatus: status,
      },
    });
    await this.refreshHealthBanner(orgId, true);
  }

  async notePricePush(orgId: string, ok: boolean): Promise<void> {
    const now = new Date();
    const existing = await this.prisma.orgAmazonHealth.findUnique({ where: { orgId } });
    if (ok) {
      await this.prisma.orgAmazonHealth.upsert({
        where: { orgId },
        create: { orgId, lastSuccessfulPricePushAt: now, pricePushFailingSince: null },
        update: { lastSuccessfulPricePushAt: now, pricePushFailingSince: null },
      });
    } else if (!existing?.pricePushFailingSince) {
      await this.prisma.orgAmazonHealth.upsert({
        where: { orgId },
        create: { orgId, pricePushFailingSince: now },
        update: { pricePushFailingSince: existing?.pricePushFailingSince ?? now },
      });
    }
    await this.refreshHealthBanner(orgId, true);
  }

  async persistHealth(orgId: string): Promise<void> {
    await this.refreshHealthBanner(orgId, true);
  }

  async evaluateAfterInventorySync(orgId: string): Promise<void> {
    await this.refreshHealthBanner(orgId, true);
    const prefs = await this.getPreferences(orgId);
    const slices = await this.loadInventorySlices(orgId);
    for (const slice of slices) {
      const subject = `${slice.sku}|${slice.marketplaceId}`;
      if (prefs.unfulfillableStock) {
        await this.applyCountAlert({
          orgId,
          kind: 'unfulfillable',
          subjectKey: subject,
          qty: slice.unfulfillableQty,
          title: 'Unfulfillable stock',
          body: this.unfulfillableBody(slice),
          url: '/stock-problems',
          payload: this.slicePayload(slice),
          bodyForIncrease: (increaseBy) => this.unfulfillableBody(slice, increaseBy),
        });
      }
      if (prefs.researchingStock) {
        await this.applyCountAlert({
          orgId,
          kind: 'researching',
          subjectKey: subject,
          qty: slice.researchingQty,
          title: 'Inventory researching',
          body: `${slice.title || slice.sku}: researching is ${slice.researchingQty} (${slice.marketplaceId}).`,
          url: '/stock-problems',
          payload: this.slicePayload(slice),
          followUpDays: RESEARCHING_CLAIM_REMINDER_DAYS,
          followUpBody: `${slice.title || slice.sku} has been researching for 30 days. Check a reimbursement claim in Seller Central.`,
        });
      }
      if (
        prefs.strandedListing &&
        listingLooksStranded({
          fulfillableQty: slice.fulfillableQty,
          listingStatus: slice.listingStatus,
          listingHasOffer: slice.listingHasOffer,
        })
      ) {
        await this.applyCountAlert({
          orgId,
          kind: 'stranded',
          subjectKey: subject,
          qty: slice.fulfillableQty,
          title: 'Stranded or suppressed listing',
          body: `${slice.title || slice.sku} has ${slice.fulfillableQty} fulfillable units but the listing is ${slice.listingStatus || 'inactive / no offer'}.`,
          url: '/inventory',
          payload: this.slicePayload(slice),
        });
      } else if (prefs.strandedListing) {
        await this.applyCountAlert({
          orgId,
          kind: 'stranded',
          subjectKey: subject,
          qty: 0,
          title: 'Stranded or suppressed listing',
          body: '',
          url: '/inventory',
        });
      }
      if (prefs.expiringStock) {
        const expired = slice.expiredQty;
        await this.applyCountAlert({
          orgId,
          kind: 'expired',
          subjectKey: subject,
          qty: expired,
          title: 'Expired stock',
          body: `${slice.title || slice.sku}: ${expired} expired unit(s).`,
          url: '/stock-problems',
          payload: this.slicePayload(slice),
        });
      }
    }
    await this.evaluatePlanningAndLost(orgId, prefs);
  }

  async evaluateAfterShipmentSync(orgId: string): Promise<void> {
    const prefs = await this.getPreferences(orgId);
    if (!prefs.inboundShipment) return;
    const userIds = await this.orgUserIds(orgId);
    if (userIds.length === 0) return;
    const shipments = await this.prisma.shipment.findMany({
      where: { userId: { in: userIds } },
      select: {
        shipmentId: true,
        shipmentStatus: true,
        deliveryDate: true,
        lastUpdatedDate: true,
        updatedAt: true,
        itemLines: {
          select: {
            sellerSku: true,
            asin: true,
            productTitle: true,
            quantityShipped: true,
            quantityReceived: true,
            quantityDamaged: true,
          },
        },
      },
    });
    const now = new Date();
    for (const shipment of shipments) {
      const status = (shipment.shipmentStatus ?? '').toUpperCase();
      const late =
        LATE_INBOUND_STATUSES.includes(status) &&
        shipment.deliveryDate != null &&
        now.getTime() - shipment.deliveryDate.getTime() > 10 * 24 * 60 * 60 * 1000;
      for (const line of shipment.itemLines) {
        const short = Math.max(0, line.quantityShipped - line.quantityReceived);
        const unsellable = line.quantityDamaged;
        const closedAt = shipment.lastUpdatedDate ?? shipment.updatedAt ?? shipment.deliveryDate;
        const closedRecently =
          closedAt != null && now.getTime() - closedAt.getTime() <= CLOSED_SHORT_LOOKBACK_MS;
        const closedShort =
          CLOSED_STATUSES.includes(status) && short > 0 && closedRecently;
        const unsellableOpen =
          unsellable > 0 && (!CLOSED_STATUSES.includes(status) || closedRecently);
        const missing = short > 0 || unsellableOpen;
        const problemQty =
          (late && missing ? Math.max(short, 1) : 0) +
          (closedShort || unsellableOpen ? short + unsellable : 0);
        const subject = `${shipment.shipmentId}|${line.sellerSku}`;
        const body = late
          ? `${shipment.shipmentId} ${line.sellerSku} still ${status} more than 10 days after expected arrival.`
          : `${line.sellerSku} on ${shipment.shipmentId}: shipped ${line.quantityShipped}, received ${line.quantityReceived}${unsellable ? `, unsellable ${unsellable}` : ''}.`;
        await this.applyCountAlert({
          orgId,
          kind: 'inbound',
          subjectKey: subject,
          qty: missing && (late || closedShort || unsellableOpen) ? Math.max(problemQty, 1) : 0,
          title: 'Inbound shipment problem',
          body,
          url: '/shipments',
          payload: {
            shipmentId: shipment.shipmentId,
            sku: line.sellerSku,
            asin: line.asin,
            shipped: line.quantityShipped,
            received: line.quantityReceived,
            unsellable,
            status,
          },
        });
      }
    }
  }

  async evaluateReturns(orgId: string): Promise<void> {
    const prefs = await this.getPreferences(orgId);
    if (!prefs.unsellableReturn) return;
    const userIds = await this.orgUserIds(orgId);
    if (userIds.length === 0) return;
    const returns = await this.prisma.fbaCustomerReturn.findMany({
      where: { userId: { in: userIds } },
    });
    const grouped = new Map<string, number>();
    const meta = new Map<string, { sku: string; asin: string | null; disposition: string }>();
    for (const row of returns) {
      if (!isUnsellableReturnDisposition(row.detailedDisposition || row.disposition)) continue;
      const key = `${row.sku}|${row.detailedDisposition || row.disposition}`;
      grouped.set(key, (grouped.get(key) ?? 0) + row.quantity);
      meta.set(key, {
        sku: row.sku,
        asin: row.asin,
        disposition: row.detailedDisposition || row.disposition,
      });
    }
    for (const [key, qty] of grouped) {
      const info = meta.get(key)!;
      await this.applyCountAlert({
        orgId,
        kind: 'unsellable_return',
        subjectKey: key,
        qty,
        title: 'Unsellable customer return',
        body: `${info.sku}: ${qty} return unit(s) marked ${info.disposition}.`,
        url: '/stock-problems',
        payload: info,
      });
    }
  }

  async syncProblemReports(orgId: string): Promise<void> {
    if (!this.amazon || !this.spApi) return;
    let ctx: { credentials: SpApiCredentials; sellerId: string | null };
    try {
      ctx = await this.amazon.getOrgAmazonSpApiListingContext(orgId);
    } catch {
      return;
    }
    const marketplaceIds =
      ctx.credentials.region === 'eu' ? ['A1F83G8C2ARO7P'] : ['ATVPDKIKX0DER'];
    const account = await this.prisma.sellerAccount.findFirst({
      where: { userId: { in: await this.orgUserIds(orgId) }, marketplace: 'amazon', isActive: true },
      select: { userId: true },
    });
    if (!account) return;
    await this.pullReport(orgId, ctx.credentials, marketplaceIds, 'GET_FBA_FULFILLMENT_CUSTOMER_RETURNS_DATA', async (text) => {
      const parsed = parseCustomerReturnsReport(text);
      if (parsed.length === 0) return;
      for (const row of parsed) {
        await this.prisma.fbaCustomerReturn.upsert({
          where: { userId_returnKey: { userId: account.userId, returnKey: row.returnKey } },
          create: { userId: account.userId, ...row },
          update: { ...row },
        });
      }
    });
    await this.pullReport(orgId, ctx.credentials, marketplaceIds, 'GET_FBA_INVENTORY_PLANNING_DATA', async (text) => {
      const parsed = parseInventoryPlanningReport(text);
      for (const row of parsed) {
        await this.prisma.fbaInventoryPlanningRow.upsert({
          where: {
            userId_sku_marketplaceId: {
              userId: account.userId,
              sku: row.sku,
              marketplaceId: row.marketplaceId || marketplaceIds[0],
            },
          },
          create: {
            userId: account.userId,
            ...row,
            marketplaceId: row.marketplaceId || marketplaceIds[0],
          },
          update: { ...row, marketplaceId: row.marketplaceId || marketplaceIds[0] },
        });
      }
    });
    await this.evaluateReturns(orgId);
    await this.evaluatePlanningAndLost(orgId, await this.getPreferences(orgId));
  }

  async exportCounts(orgId: string) {
    const userIds = await this.orgUserIds(orgId);
    const health = await this.prisma.orgAmazonHealth.findUnique({ where: { orgId } });
    const slices = await this.loadInventorySlices(orgId);
    const bySku = new Map<string, ReturnType<StockAlertsService['slicePayload']>>();
    for (const slice of slices) {
      const existing = bySku.get(slice.sku);
      if (!existing) bySku.set(slice.sku, this.slicePayload(slice));
      else {
        existing.unfulfillableQty = (existing.unfulfillableQty ?? 0) + slice.unfulfillableQty;
        existing.researchingQty = (existing.researchingQty ?? 0) + slice.researchingQty;
        existing.expiredQty = (existing.expiredQty ?? 0) + slice.expiredQty;
        existing.fulfillableQty = (existing.fulfillableQty ?? 0) + slice.fulfillableQty;
      }
    }
    const planning = userIds.length
      ? await this.prisma.fbaInventoryPlanningRow.findMany({ where: { userId: { in: userIds } } })
      : [];
    const returns = userIds.length
      ? await this.prisma.fbaCustomerReturn.findMany({ where: { userId: { in: userIds } } })
      : [];
    return {
      bySku,
      planning,
      returns,
      health: health
        ? {
            ordersLastSyncedAt: health.ordersLastSyncedAt,
            lastSpApiError: health.lastSpApiError
              ? { message: health.lastSpApiError, at: health.lastSpApiErrorAt }
              : null,
            lastSuccessfulPricePushAt: health.lastSuccessfulPricePushAt,
          }
        : {
            ordersLastSyncedAt: null,
            lastSpApiError: null,
            lastSuccessfulPricePushAt: null,
          },
    };
  }

  private async refreshHealthBanner(orgId: string, notify = false) {
    const userIds = await this.orgUserIds(orgId);
    const account = userIds.length
      ? await this.prisma.sellerAccount.findFirst({
          where: { userId: { in: userIds }, marketplace: 'amazon', isActive: true },
          orderBy: { ordersLastSyncedAt: 'desc' },
          select: { ordersLastSyncedAt: true },
        })
      : null;
    const row = await this.prisma.orgAmazonHealth.findUnique({ where: { orgId } });
    const evaln = evaluateAmazonHealth({
      amazonLinked: Boolean(account),
      lastSpApiErrorStatus: row?.lastSpApiErrorStatus ?? null,
      lastSpApiErrorAt: row?.lastSpApiErrorAt ?? null,
      lastSuccessfulSpApiAt: row?.lastSuccessfulSpApiAt ?? null,
      lastSpApiError: row?.lastSpApiError ?? null,
      pricePushFailingSince: row?.pricePushFailingSince ?? null,
      ordersLastSyncedAt: account?.ordersLastSyncedAt ?? row?.ordersLastSyncedAt ?? null,
    });
    const saved = await this.prisma.orgAmazonHealth.upsert({
      where: { orgId },
      create: {
        orgId,
        ordersLastSyncedAt: account?.ordersLastSyncedAt ?? null,
        bannerActive: evaln.unhealthy,
        bannerReason: evaln.bannerReason,
      },
      update: {
        ordersLastSyncedAt: account?.ordersLastSyncedAt ?? row?.ordersLastSyncedAt ?? null,
        bannerActive: evaln.unhealthy,
        bannerReason: evaln.bannerReason,
      },
    });
    const prefs = await this.getPreferences(orgId);
    if (
      notify &&
      prefs.amazonHealth &&
      evaln.unhealthy &&
      (!saved.lastHealthAlertAt || Date.now() - saved.lastHealthAlertAt.getTime() >= HEALTH_ALERT_COOLDOWN_MS)
    ) {
      await this.push.notifyOrg(
        orgId,
        {
          title: 'Amazon sync needs attention',
          body: healthPushBody(evaln),
          url: '/dashboard',
          tag: 'amazon-health',
        },
        {
          dedupeKey: `amazon-health:${orgId}`,
          dedupeTtlSec: Math.ceil(HEALTH_ALERT_COOLDOWN_MS / 1000),
        },
      );
      await this.prisma.orgAmazonHealth.update({
        where: { orgId },
        data: { lastHealthAlertAt: new Date() },
      });
    }
    return saved;
  }

  private async evaluatePlanningAndLost(orgId: string, prefs: NotificationPrefs) {
    const userIds = await this.orgUserIds(orgId);
    if (userIds.length === 0) return;
    const now = new Date();
    if (prefs.agedInventory || prefs.expiringStock) {
      const rows = await this.prisma.fbaInventoryPlanningRow.findMany({
        where: { userId: { in: userIds } },
      });
      for (const row of rows) {
        const subject = `${row.sku}|${row.marketplaceId}`;
        if (prefs.agedInventory) {
          const approaching = approachingAgedQty(row);
          const already = agedSurchargeQty(row);
          await this.applyCountAlert({
            orgId,
            kind: 'aged',
            subjectKey: subject,
            qty: approaching + already,
            title: 'Aged inventory surcharge',
            body: `${row.sku}: ${approaching} unit(s) in the 91–180 day bucket (within the window before Amazon's 181-day surcharge) and ${already} already past 181 days.`,
            url: '/stock-problems',
            payload: { sku: row.sku, asin: row.asin, approaching, already },
          });
        }
        if (prefs.expiringStock && expiringWithinDays(row.expirationDate, now, 60)) {
          await this.applyCountAlert({
            orgId,
            kind: 'expiring',
            subjectKey: subject,
            qty: Math.max(1, row.availableQty),
            title: 'Stock expiring soon',
            body: `${row.sku} expires on ${row.expirationDate?.toISOString().slice(0, 10)}.`,
            url: '/stock-problems',
            payload: { sku: row.sku, asin: row.asin, expirationDate: row.expirationDate },
          });
        } else if (prefs.expiringStock) {
          await this.applyCountAlert({
            orgId,
            kind: 'expiring',
            subjectKey: subject,
            qty: 0,
            title: 'Stock expiring soon',
            body: '',
            url: '/stock-problems',
          });
        }
      }
    }
    if (!prefs.lostDamagedReimbursement) return;
    const reimbursed = new Set(
      (
        await this.prisma.fbaReimbursement.findMany({
          where: { userId: { in: userIds } },
          select: { sellerSku: true, reason: true },
        })
      )
        .filter((r) => LOST_REIMBURSEMENT_REASONS.some((k) => r.reason.toLowerCase().includes(k.replace(/_/g, ''))) || /lost|damaged/.test(r.reason.toLowerCase()))
        .map((r) => r.sellerSku),
    );
    const slices = await this.loadInventorySlices(orgId);
    for (const slice of slices) {
      const open = slice.researchingQty + slice.warehouseDamagedQty;
      const covered = reimbursed.has(slice.sku);
      await this.applyCountAlert({
        orgId,
        kind: 'lost_damaged',
        subjectKey: `${slice.sku}|${slice.marketplaceId}`,
        qty: covered ? 0 : open,
        title: 'Lost or damaged stock unreimbursed',
        body: `${slice.title || slice.sku}: ${open} researching/damaged unit(s) with no matching reimbursement.`,
        url: '/stock-problems',
        payload: this.slicePayload(slice),
        notifyAfterDays: 45,
        followUpDays: 45,
        followUpBody: `${slice.title || slice.sku} still has lost or damaged units after 45 days with no matching reimbursement.`,
      });
    }
  }

  private async applyCountAlert(args: {
    orgId: string;
    kind: string;
    subjectKey: string;
    qty: number;
    title: string;
    body: string;
    url: string;
    payload?: Record<string, unknown>;
    followUpDays?: number | null;
    followUpBody?: string;
    reminderDays?: number;
    notifyAfterDays?: number | null;
    bodyForIncrease?: (increaseBy: number) => string;
  }) {
    const existing = await this.prisma.stockAlertCursor.findUnique({
      where: {
        orgId_kind_subjectKey: {
          orgId: args.orgId,
          kind: args.kind,
          subjectKey: args.subjectKey,
        },
      },
    });
    const previous: StockAlertCursorLike | null = existing
      ? {
          lastQty: existing.lastQty,
          lastAlertedQty: existing.lastAlertedQty,
          firstOpenAt: existing.firstOpenAt,
          lastAlertAt: existing.lastAlertAt,
          reminder7SentAt: existing.reminder7SentAt,
          reminder30SentAt: existing.reminder30SentAt,
          resolvedAt: existing.resolvedAt,
        }
      : null;
    const decision = decideStockAlertIncrease({
      currentQty: args.qty,
      previous,
      reminderDays: args.reminderDays,
      followUpDays: args.followUpDays ?? null,
      notifyAfterDays: args.notifyAfterDays ?? null,
    });
    await this.prisma.stockAlertCursor.upsert({
      where: {
        orgId_kind_subjectKey: {
          orgId: args.orgId,
          kind: args.kind,
          subjectKey: args.subjectKey,
        },
      },
      create: {
        orgId: args.orgId,
        kind: args.kind,
        subjectKey: args.subjectKey,
        lastQty: decision.nextLastQty,
        lastAlertedQty: decision.nextLastAlertedQty,
        firstOpenAt: decision.nextFirstOpenAt,
        lastAlertAt: decision.alertIncrease ? new Date() : null,
        reminder7SentAt: decision.remind7 ? new Date() : null,
        reminder30SentAt: decision.remind30 ? new Date() : null,
        resolvedAt: decision.resolve ? new Date() : null,
        payload: (args.payload ?? undefined) as object | undefined,
      },
      update: {
        lastQty: decision.nextLastQty,
        lastAlertedQty: decision.nextLastAlertedQty,
        firstOpenAt: decision.nextFirstOpenAt,
        lastAlertAt: decision.alertIncrease ? new Date() : existing?.lastAlertAt,
        reminder7SentAt: decision.remind7 ? new Date() : existing?.reminder7SentAt,
        reminder30SentAt: decision.remind30 ? new Date() : existing?.reminder30SentAt,
        resolvedAt: decision.resolve ? new Date() : decision.nextLastQty > 0 ? null : existing?.resolvedAt,
        payload: (args.payload ?? existing?.payload ?? undefined) as object | undefined,
      },
    });
    if (!args.body) return;
    if (decision.alertIncrease) {
      await this.push.notifyOrg(args.orgId, {
        title: args.title,
        body: args.bodyForIncrease ? args.bodyForIncrease(decision.increaseBy) : args.body,
        url: args.url,
        tag: `${args.kind}-${args.subjectKey}`.slice(0, 120),
      });
    } else if (decision.remind7 || decision.remind30) {
      await this.push.notifyOrg(args.orgId, {
        title: `${args.title} reminder`,
        body: decision.remind30 && args.followUpBody ? args.followUpBody : `Still open: ${args.body}`,
        url: args.url,
        tag: `${args.kind}-remind-${args.subjectKey}`.slice(0, 120),
      });
    }
  }

  private async loadInventorySlices(orgId: string) {
    const userIds = await this.orgUserIds(orgId);
    if (userIds.length === 0) return [];
    const rows = await this.prisma.inventoryByMarketplace.findMany({
      where: { userId: { in: userIds } },
      select: {
        marketplaceId: true,
        fulfillableQty: true,
        researchingQty: true,
        unfulfillableQty: true,
        expiredQty: true,
        warehouseDamagedQty: true,
        customerDamagedQty: true,
        carrierDamagedQty: true,
        defectiveQty: true,
        distributorDamagedQty: true,
        listingStatus: true,
        listingHasOffer: true,
        rawJson: true,
        product: {
          select: {
            sku: true,
            asin: true,
            title: true,
            imageUrl: true,
            costOfGoods: true,
            currentListedPrice: true,
          },
        },
      },
    });
    const byKey = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      const key = `${row.product.sku}|${row.marketplaceId}`;
      if (!byKey.has(key)) byKey.set(key, row);
    }
    return [...byKey.values()].map((row) => {
      const breakdown = parseUnfulfillableBreakdown(row.rawJson);
      return {
        sku: row.product.sku,
        asin: row.product.asin,
        title: row.product.title,
        imageUrl: row.product.imageUrl,
        marketplaceId: row.marketplaceId,
        fulfillableQty: row.fulfillableQty,
        researchingQty: row.researchingQty,
        unfulfillableQty: row.unfulfillableQty,
        expiredQty: row.expiredQty,
        warehouseDamagedQty: row.warehouseDamagedQty,
        customerDamagedQty: row.customerDamagedQty || breakdown.customerDamaged,
        carrierDamagedQty: row.carrierDamagedQty || breakdown.carrierDamaged,
        defectiveQty: row.defectiveQty || breakdown.defective,
        distributorDamagedQty: row.distributorDamagedQty || breakdown.distributorDamaged,
        listingStatus: row.listingStatus,
        listingHasOffer: row.listingHasOffer,
        cost: num(row.product.costOfGoods),
        price: num(row.product.currentListedPrice),
        reason: formatUnfulfillableReasons({
          customerDamaged: row.customerDamagedQty || breakdown.customerDamaged,
          warehouseDamaged: row.warehouseDamagedQty || breakdown.warehouseDamaged,
          carrierDamaged: row.carrierDamagedQty || breakdown.carrierDamaged,
          distributorDamaged: row.distributorDamagedQty || breakdown.distributorDamaged,
          defective: row.defectiveQty || breakdown.defective,
          expired: row.expiredQty || breakdown.expired,
        }),
      };
    });
  }

  private slicePayload(slice: {
    sku: string;
    asin: string | null;
    title: string | null;
    marketplaceId: string;
    unfulfillableQty: number;
    researchingQty: number;
    expiredQty: number;
    fulfillableQty: number;
    reason: string | null;
    cost: number | null;
    price: number | null;
  }) {
    return {
      sku: slice.sku,
      asin: slice.asin,
      title: slice.title,
      marketplaceId: slice.marketplaceId,
      unfulfillableQty: slice.unfulfillableQty,
      researchingQty: slice.researchingQty,
      expiredQty: slice.expiredQty,
      fulfillableQty: slice.fulfillableQty,
      reason: slice.reason,
      stockCostAtRisk: slice.cost != null ? round2(slice.cost * slice.unfulfillableQty) : null,
      resaleValueAtRisk: slice.price != null ? round2(slice.price * slice.unfulfillableQty) : null,
    };
  }

  private unfulfillableBody(
    slice: {
      title: string | null;
      sku: string;
      asin: string | null;
      marketplaceId: string;
      unfulfillableQty: number;
      reason: string | null;
      cost: number | null;
      price: number | null;
    },
    increaseBy?: number,
  ) {
    const newly =
      increaseBy != null && increaseBy > 0 ? `${increaseBy} unit(s) newly unfulfillable. ` : '';
    const cost = slice.cost != null ? ` Cost at risk £${round2(slice.cost * slice.unfulfillableQty)}.` : '';
    const resale = slice.price != null ? ` Resale value £${round2(slice.price * slice.unfulfillableQty)}.` : '';
    const reason = slice.reason ? ` Reason: ${slice.reason}.` : '';
    return `${slice.title || slice.sku} (${slice.sku}${slice.asin ? ` / ${slice.asin}` : ''}) ${slice.marketplaceId}: ${newly}${slice.unfulfillableQty} unfulfillable now.${reason}${cost}${resale} Create a removal order or check reimbursement in Seller Central.`;
  }

  private async orgUserIds(orgId: string): Promise<string[]> {
    const members = await this.users.getOrgMemberUserIds(orgId);
    if (members.length <= 1) return members;
    const accounts = await this.prisma.sellerAccount.findMany({
      where: { userId: { in: members }, marketplace: 'amazon', isActive: true },
      select: { userId: true, sellerId: true, ordersLastSyncedAt: true, updatedAt: true },
    });
    const accountByUser = new Map(accounts.map((a) => [a.userId, a] as const));
    const groups = new Map<string, string[]>();
    for (const uid of members) {
      const acc = accountByUser.get(uid);
      const sid = acc?.sellerId != null ? String(acc.sellerId).trim().toUpperCase() : '';
      const key = sid || `__user_${uid}`;
      const arr = groups.get(key) ?? [];
      arr.push(uid);
      groups.set(key, arr);
    }
    const out: string[] = [];
    for (const uids of groups.values()) {
      if (uids.length === 1) {
        out.push(uids[0]!);
        continue;
      }
      let best = uids[0]!;
      let bestTs = -1;
      for (const uid of uids) {
        const acc = accountByUser.get(uid);
        const ts = Math.max(
          acc?.ordersLastSyncedAt instanceof Date ? acc.ordersLastSyncedAt.getTime() : 0,
          acc?.updatedAt instanceof Date ? acc.updatedAt.getTime() : 0,
        );
        if (ts > bestTs || (ts === bestTs && uid < best)) {
          bestTs = ts;
          best = uid;
        }
      }
      out.push(best);
    }
    return [...new Set(out)];
  }

  private async readHealthSnapshot(orgId: string) {
    const userIds = await this.orgUserIds(orgId);
    const account = userIds.length
      ? await this.prisma.sellerAccount.findFirst({
          where: { userId: { in: userIds }, marketplace: 'amazon', isActive: true },
          orderBy: { ordersLastSyncedAt: 'desc' },
          select: { ordersLastSyncedAt: true },
        })
      : null;
    const row = await this.prisma.orgAmazonHealth.findUnique({ where: { orgId } });
    const evaln = evaluateAmazonHealth({
      amazonLinked: Boolean(account),
      lastSpApiErrorStatus: row?.lastSpApiErrorStatus ?? null,
      lastSpApiErrorAt: row?.lastSpApiErrorAt ?? null,
      lastSuccessfulSpApiAt: row?.lastSuccessfulSpApiAt ?? null,
      lastSpApiError: row?.lastSpApiError ?? null,
      pricePushFailingSince: row?.pricePushFailingSince ?? null,
      ordersLastSyncedAt: account?.ordersLastSyncedAt ?? row?.ordersLastSyncedAt ?? null,
    });
    return {
      bannerActive: evaln.unhealthy,
      bannerReason: evaln.bannerReason,
      lastSpApiError: row?.lastSpApiError ?? null,
      lastSpApiErrorAt: row?.lastSpApiErrorAt ?? null,
      ordersLastSyncedAt: account?.ordersLastSyncedAt ?? row?.ordersLastSyncedAt ?? null,
      lastSuccessfulPricePushAt: row?.lastSuccessfulPricePushAt ?? null,
    };
  }

  private async listInboundProblems(userIds: string[]) {
    const shipments = await this.prisma.shipment.findMany({
      where: { userId: { in: userIds } },
      select: {
        shipmentId: true,
        shipmentStatus: true,
        deliveryDate: true,
        lastUpdatedDate: true,
        updatedAt: true,
        itemLines: {
          select: {
            sellerSku: true,
            asin: true,
            quantityShipped: true,
            quantityReceived: true,
            quantityDamaged: true,
          },
        },
      },
    });
    const now = new Date();
    const out: Array<{
      shipmentId: string;
      sku: string;
      asin: string | null;
      status: string;
      shipped: number;
      received: number;
      unsellable: number;
      late: boolean;
    }> = [];
    for (const shipment of shipments) {
      const status = (shipment.shipmentStatus ?? '').toUpperCase();
      const late =
        LATE_INBOUND_STATUSES.includes(status) &&
        shipment.deliveryDate != null &&
        now.getTime() - shipment.deliveryDate.getTime() > 10 * 24 * 60 * 60 * 1000;
      for (const line of shipment.itemLines) {
        const short = line.quantityReceived < line.quantityShipped;
        const closedAt = shipment.lastUpdatedDate ?? shipment.updatedAt ?? shipment.deliveryDate;
        const closedRecently =
          closedAt != null && now.getTime() - closedAt.getTime() <= CLOSED_SHORT_LOOKBACK_MS;
        const closedShort = CLOSED_STATUSES.includes(status) && short && closedRecently;
        const damaged =
          line.quantityDamaged > 0 && (!CLOSED_STATUSES.includes(status) || closedRecently);
        if (!short && !damaged) continue;
        if (!late && !closedShort && !damaged) continue;
        out.push({
          shipmentId: shipment.shipmentId,
          sku: line.sellerSku,
          asin: line.asin,
          status,
          shipped: line.quantityShipped,
          received: line.quantityReceived,
          unsellable: line.quantityDamaged,
          late,
        });
      }
    }
    return out;
  }

  private async pullReport(
    orgId: string,
    credentials: SpApiCredentials,
    marketplaceIds: string[],
    reportType: string,
    onText: (text: string) => Promise<void>,
  ) {
    if (!this.spApi) return;
    try {
      const created = (await this.spApi.createReport(credentials, {
        reportType,
        dataStartTime: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString(),
        dataEndTime: new Date().toISOString(),
        marketplaceIds,
      })) as { reportId?: string };
      const reportId = created?.reportId;
      if (!reportId) return;
      let documentId: string | null = null;
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        const report = (await this.spApi.getReport(credentials, reportId)) as {
          processingStatus?: string;
          reportDocumentId?: string;
        };
        const status = report?.processingStatus ?? '';
        if (status === 'DONE') {
          documentId = report.reportDocumentId ?? null;
          break;
        }
        if (status === 'CANCELLED' || status === 'FATAL') return;
      }
      if (!documentId) return;
      const doc = (await this.spApi.getReportDocument(credentials, documentId)) as {
        url?: string;
        compressionAlgorithm?: string | null;
      };
      if (!doc?.url) return;
      const text = await this.spApi.downloadReportText(doc.url, doc.compressionAlgorithm);
      await onText(text);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`[stock-alerts] ${reportType} failed for org ${orgId}: ${sanitizeSpApiErrorMessage(msg)}`);
    }
  }
}

function num(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
