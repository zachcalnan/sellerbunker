import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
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

@Injectable()
export class PrepCenterUnshippedService {
  private readonly logger = new Logger(PrepCenterUnshippedService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly inbound: PrepCenterInboundSheetService,
    private readonly sheets: GoogleSheetsClient,
  ) {}

  async getUnshipped(
    orgId: string,
    opts: { minDaysAtPrep?: number; includeNotCheckedIn?: boolean },
  ): Promise<PrepUnshippedResponse> {
    if (!this.inbound.isConfigured()) {
      throw new ServiceUnavailableException('Prep inbound Google Sheet is not configured');
    }
    const spreadsheetId = this.inbound.getSpreadsheetId();
    const tab = this.inbound.getTabTitle();
    const values = await this.inbound.readInboundGrid();
    const rows = parsePrepInboundSheetRows(values);
    const shipments = await this.loadShipmentLines(orgId);
    const addedToShipment = await this.loadAddedToShipmentLines();
    const allocated = allocatePrepUnshipped({
      rows,
      shipments,
      addedToShipment,
      today: londonToday(),
      minDaysAtPrep: opts.minDaysAtPrep ?? 0,
      includeNotCheckedIn: opts.includeNotCheckedIn === true,
    });
    const enriched = await this.attachCatalog(orgId, allocated.unshipped);
    const lots = await this.attachCatalog(orgId, allocated.lots);
    const unshippedUnits = enriched.reduce((s, r) => s + r.qtyUnshipped, 0);
    const body: PrepUnshippedResponse = {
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
      unresolved: allocated.unresolved,
    };
    if (opts.includeNotCheckedIn) body.notCheckedIn = allocated.notCheckedIn;
    return body;
  }

  private async loadAddedToShipmentLines(): Promise<PrepShipmentAllocLine[]> {
    if (!this.sheets.isAuthConfigured()) return [];
    const months = lastThreePrepBillingMonths();
    const lines: PrepShipmentAllocLine[] = [];
    for (const month of months) {
      try {
        const values = await this.sheets.getValues(
          `'${month.name}'!A1:Z`,
          PREP_BILLING_SPREADSHEET_ID,
        );
        lines.push(...parsePrepAddedToShipmentRows(values));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.logger.warn(`prep added-to-shipment read ${month.name} failed: ${msg}`);
      }
    }
    return lines;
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
