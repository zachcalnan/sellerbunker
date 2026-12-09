import { Injectable, Logger, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { UsersService } from '../users/users.service';
import { GoogleSheetsClient } from './google-sheets.client';
import { lastThreePrepBillingMonths } from './prep-billing-sheet.service';
import { PrepCenterInboundSheetService } from './prep-center-inbound-sheet.service';
import {
  allocatePrepUnshipped,
  londonToday,
  parsePrepAddedToShipmentRows,
  parsePrepInboundSheetRows,
  pickRichestShipmentCopies,
  type PrepLot,
  type PrepShipmentAllocLine,
  type PrepUnshippedLot,
} from './prep-center-unshipped.util';

export type PrepUnshippedResponse = {
  generatedAt: string;
  spreadsheetId: string;
  tab: string;
  counts: {
    checkedInLots: number;
    checkedInUnits: number;
    unshippedLots: number;
    unshippedUnits: number;
  };
  unshipped: Array<
    PrepUnshippedLot & { imageUrl: string | null; catalogTitle: string | null }
  >;
  lots: Array<PrepLot & { imageUrl: string | null; catalogTitle: string | null }>;
  notCheckedIn?: ReturnType<typeof allocatePrepUnshipped>['notCheckedIn'];
  unresolved: ReturnType<typeof allocatePrepUnshipped>['unresolved'];
};

const PREP_BILLING_SPREADSHEET_ID = '1LOELZ22INpHa0_4eLLEbNxtseBovRJ-YVP_osTFsVfU';
const CACHE_PREFIX = 'prep-center:unshipped:v1:';
const CACHE_ORGS_KEY = 'prep-center:unshipped:orgs';
/** Keep the last good snapshot even if a refresh fails. */
const CACHE_TTL_SEC = 48 * 60 * 60;
const REFRESH_EVERY_MS = 15 * 60 * 1000;

@Injectable()
export class PrepCenterUnshippedService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrepCenterUnshippedService.name);
  private interval: ReturnType<typeof setInterval> | null = null;
  private bootTimeout: ReturnType<typeof setTimeout> | null = null;
  private refreshing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly inbound: PrepCenterInboundSheetService,
    private readonly sheets: GoogleSheetsClient,
    private readonly redis: RedisService,
  ) {}

  onModuleInit(): void {
    const orgId = (process.env.SELLERBUNKER_API_ORG_ID ?? '').trim();
    if (orgId) void this.redis.getClient().sadd(CACHE_ORGS_KEY, orgId);
    this.bootTimeout = setTimeout(() => void this.refreshTrackedOrgs('boot'), 20_000);
    this.interval = setInterval(() => void this.refreshTrackedOrgs('interval'), REFRESH_EVERY_MS);
  }

  onModuleDestroy(): void {
    if (this.bootTimeout) clearTimeout(this.bootTimeout);
    if (this.interval) clearInterval(this.interval);
  }

  async getUnshipped(
    orgId: string,
    opts: { minDaysAtPrep?: number; includeNotCheckedIn?: boolean },
  ): Promise<PrepUnshippedResponse> {
    await this.redis.getClient().sadd(CACHE_ORGS_KEY, orgId);
    const cached = await this.readCache(orgId);
    if (cached) return this.applyQuery(cached, opts);
    const fresh = await this.refreshOrg(orgId);
    return this.applyQuery(fresh, opts);
  }

  private async refreshTrackedOrgs(reason: string): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const orgIds = await this.redis.getClient().smembers(CACHE_ORGS_KEY);
      if (orgIds.length === 0) return;
      this.logger.log(`[prep-center] ${reason} refresh for ${orgIds.length} org(s)`);
      for (const orgId of orgIds) {
        try {
          await this.refreshOrg(orgId);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          this.logger.warn(`[prep-center] refresh org=${orgId} failed: ${msg}`);
        }
      }
    } finally {
      this.refreshing = false;
    }
  }

  private async refreshOrg(orgId: string): Promise<PrepUnshippedResponse> {
    const body = await this.buildSnapshot(orgId);
    await this.redis.set(CACHE_PREFIX + orgId, JSON.stringify(body), CACHE_TTL_SEC);
    return body;
  }

  private async readCache(orgId: string): Promise<PrepUnshippedResponse | null> {
    try {
      const raw = await this.redis.get(CACHE_PREFIX + orgId);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as PrepUnshippedResponse;
      if (!parsed || !Array.isArray(parsed.lots)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  private applyQuery(
    body: PrepUnshippedResponse,
    opts: { minDaysAtPrep?: number; includeNotCheckedIn?: boolean },
  ): PrepUnshippedResponse {
    const minDays = Math.max(0, opts.minDaysAtPrep ?? 0);
    const unshipped =
      minDays > 0
        ? body.unshipped.filter((row) => row.daysAtPrep == null || row.daysAtPrep >= minDays)
        : body.unshipped;
    const next: PrepUnshippedResponse = {
      ...body,
      unshipped,
      counts: {
        ...body.counts,
        unshippedLots: unshipped.length,
        unshippedUnits: unshipped.reduce((sum, row) => sum + row.qtyUnshipped, 0),
      },
    };
    if (!opts.includeNotCheckedIn) delete next.notCheckedIn;
    return next;
  }

  private async buildSnapshot(orgId: string): Promise<PrepUnshippedResponse> {
    if (!this.inbound.isConfigured()) {
      throw new ServiceUnavailableException('Prep inbound Google Sheet is not configured');
    }
    const spreadsheetId = this.inbound.getSpreadsheetId();
    const tab = this.inbound.getTabTitle();
    const [values, shipments, addedToShipment] = await Promise.all([
      this.inbound.readInboundGrid(),
      this.loadShipmentLines(orgId),
      this.loadAddedToShipmentLines(),
    ]);
    const rows = parsePrepInboundSheetRows(values);
    const allocated = allocatePrepUnshipped({
      rows,
      shipments,
      addedToShipment,
      today: londonToday(),
      minDaysAtPrep: 0,
      includeNotCheckedIn: true,
    });
    const enriched = await this.attachCatalog(orgId, allocated.unshipped);
    const lots = await this.attachCatalog(orgId, allocated.lots);
    const unshippedUnits = enriched.reduce((s, r) => s + r.qtyUnshipped, 0);
    return {
      generatedAt: new Date().toISOString(),
      spreadsheetId,
      tab,
      counts: {
        checkedInLots: allocated.checkedInLots,
        checkedInUnits: allocated.checkedInUnits,
        unshippedLots: enriched.length,
        unshippedUnits,
      },
      unshipped: enriched,
      lots,
      notCheckedIn: allocated.notCheckedIn,
      unresolved: allocated.unresolved,
    };
  }

  private async loadAddedToShipmentLines(): Promise<PrepShipmentAllocLine[]> {
    if (!this.sheets.isAuthConfigured()) return [];
    const months = lastThreePrepBillingMonths();
    const grids = await Promise.all(
      months.map(async (month) => {
        try {
          return await this.sheets.getValues(`'${month.name}'!A1:Z`, PREP_BILLING_SPREADSHEET_ID);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          this.logger.warn(`prep added-to-shipment read ${month.name} failed: ${msg}`);
          return [] as string[][];
        }
      }),
    );
    return grids.flatMap((values) => parsePrepAddedToShipmentRows(values));
  }

  private async loadShipmentLines(orgId: string): Promise<PrepShipmentAllocLine[]> {
    const members = await this.users.getOrgMemberUserIds(orgId);
    if (members.length === 0) return [];
    const accounts = await this.prisma.sellerAccount.findMany({
      where: { userId: { in: members }, marketplace: 'amazon', isActive: true },
      select: { sellerId: true },
    });
    const sellerIds = [
      ...new Set(
        accounts
          .map((a) => String(a.sellerId ?? '').trim().toUpperCase())
          .filter((s) => s.length > 0),
      ),
    ];
    const userIds = new Set(members);
    if (sellerIds.length > 0) {
      const linked = await this.prisma.sellerAccount.findMany({
        where: { marketplace: 'amazon', isActive: true, sellerId: { in: sellerIds } },
        select: { userId: true },
      });
      for (const a of linked) userIds.add(a.userId);
    }
    const rows = await this.prisma.shipment.findMany({
      where: { userId: { in: [...userIds] } },
      include: { itemLines: true },
    });
    const canonical = pickRichestShipmentCopies(
      rows.map((s) => ({
        shipmentId: s.shipmentId,
        lineCount: s.itemLines.length,
        unitsSent: s.unitsSent,
        updatedAtMs: s.updatedAt.getTime(),
        row: s,
      })),
    );
    const lines: PrepShipmentAllocLine[] = [];
    for (const c of canonical) {
      const s = c.row;
      for (const line of s.itemLines) {
        lines.push({
          shipmentId: s.shipmentId,
          status: s.shipmentStatus,
          createdAt: s.createdDate ?? s.createdAt,
          unitsReceived: s.unitsReceived,
          asin: line.asin,
          sku: line.sellerSku,
          quantityShipped: line.quantityShipped,
          quantityReceived: line.quantityReceived,
        });
      }
    }
    return lines;
  }

  private async attachCatalog<T extends PrepUnshippedLot>(orgId: string, lots: T[]) {
    const asins = [...new Set(lots.map((l) => l.asin).filter((a): a is string => Boolean(a)))];
    const members = await this.users.getOrgMemberUserIds(orgId);
    const products =
      asins.length === 0 || members.length === 0
        ? []
        : await this.prisma.product.findMany({
            where: { userId: { in: members }, asin: { in: asins } },
            select: { asin: true, title: true, imageUrl: true, sku: true },
          });
    const byAsin = new Map<string, { title: string | null; imageUrl: string | null }>();
    for (const p of products) {
      const asin = String(p.asin ?? '').trim().toUpperCase();
      if (!asin) continue;
      const prev = byAsin.get(asin);
      if (!prev || (!prev.imageUrl && p.imageUrl) || (!prev.title && p.title)) {
        byAsin.set(asin, { title: p.title, imageUrl: p.imageUrl });
      }
    }
    return lots.map((lot) => {
      const cat = lot.asin ? byAsin.get(lot.asin) : undefined;
      return {
        ...lot,
        imageUrl: cat?.imageUrl ?? null,
        catalogTitle: cat?.title ?? null,
      };
    });
  }
}
