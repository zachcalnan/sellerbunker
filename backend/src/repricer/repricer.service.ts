import { BadRequestException, Inject, Injectable, Logger, Optional, forwardRef } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { UsersService } from '../users/users.service';
import { AmazonSpApiClient, SpApiCredentials } from '../amazon/sp-api.client';
import { KeepaClient } from '../amazon/keepa.client';
import { marketplaceIdToKeepaDomain } from '../amazon/keepa-deal-check.util';
import { summarizeKeepaProduct } from '../amazon/keepa-product-summary.util';
import { applyPriceWalkUp, walkUpCeiling, walkUpKeepaMultiple } from './repricer-walk-up';
import { applySkuMax, cogsFrozen, enforceProtection, protectedFloor } from './repricer-protection';
import {
  capWalkUpAtMarket,
  countOffersWithin2Pct,
  decideSmart,
  q4Multiplier,
  shouldSkipMarketWalkUp,
  smartCeiling,
  toggleSmartRule,
} from './repricer-smart';
import { AmazonService } from '../amazon/amazon.service';
import { StockAlertsService } from '../stock-alerts/stock-alerts.service';
import {
  formatUnfulfillableReasons,
  parseUnfulfillableBreakdown,
} from '../stock-alerts/unfulfillable-reason.util';
import {
  agedSurchargeQty,
  approachingAgedQty,
  expiringWithinDays,
} from '../stock-alerts/stock-alert-reports.util';
import { isUnsellableReturnDisposition } from '../stock-alerts/unfulfillable-reason.util';
import { listingLooksStranded } from '../stock-alerts/listing-status.util';
import {
  isListingsGetRetryableError,
  marketplaceIdToListingCurrency,
  parseListingPatchMetaFromGetListingsItem,
} from './repricer-listing-patch-meta.util';
import {
  parseFeesEstimateBreakdownForRepricerFloor,
  parseFeesEstimateListingPrice,
} from '../amazon/product-fees-estimate-parse.util';
import { amountInclVatFromEx } from '../common/vat.util';
import {
  REPRICER_EXPORT_MAX_TAKE,
  repricerEngineSettingsForExport,
  round2,
  serializeVatSettingsForExport,
  smallestPriceMeeting,
  summarizeRepricerLogForExport,
  toNumOrNull,
} from './repricer-export.util';

@Injectable()
export class RepricerService {
  private readonly logger = new Logger(RepricerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly usersService: UsersService,
    private readonly spApiClient: AmazonSpApiClient,
    @Inject(forwardRef(() => AmazonService))
    private readonly amazonService: AmazonService,
    private readonly keepa: KeepaClient,
    @Optional()
    @Inject(forwardRef(() => StockAlertsService))
    private readonly stockAlerts?: StockAlertsService,
  ) {}

  private async getOrgMemberUserIds(orgId: string): Promise<string[]> {
    return this.usersService.getOrgMemberUserIds(orgId);
  }

  private isSuspiciousCogs(cost: number | null, currentPrice: number | null): boolean {
    if (cost == null || !Number.isFinite(cost) || cost <= 0) return false;
    if (currentPrice == null || !Number.isFinite(currentPrice) || currentPrice <= 0) return false;
    // If an item sells for meaningful money but COGS is tiny, it is usually a bad COGS entry (wrong unit / divided twice).
    // Avoid repricing on it and avoid showing misleading ROI%.
    return currentPrice >= 10 && cost < 1;
  }

  private static readonly REPRICER_SYSTEM_SKUS = new Set(['AMAZON_GENERIC', 'AMAZON_MULTI']);

  private pickRepricerCandidateRow<
    T extends {
      productId: string;
      availableQty: number;
      totalQty: number;
      activeUnits30d: number;
    },
  >(a: T, b: T, repricerProductIds: Set<string>): T {
    const aSel = repricerProductIds.has(a.productId);
    const bSel = repricerProductIds.has(b.productId);
    if (aSel && !bSel) return a;
    if (!aSel && bSel) return b;
    if (b.availableQty !== a.availableQty) return b.availableQty > a.availableQty ? b : a;
    if (b.totalQty !== a.totalQty) return b.totalQty > a.totalQty ? b : a;
    if (b.activeUnits30d !== a.activeUnits30d) return b.activeUnits30d > a.activeUnits30d ? b : a;
    return b;
  }

  async listCandidates(
    orgId: string,
    opts?: { page?: number; pageSize?: number; q?: string; asins?: string[] },
  ): Promise<{
    meta: { build: string };
    items: Array<{
      productId: string;
      sku: string;
      asin: string | null;
      title: string | null;
      imageUrl: string | null;
      totalQty: number;
      availableQty: number;
      activeUnits30d: number;
      currentListedPrice: number | null;
      currentListedPriceUpdatedAt: Date | null;
      costOfGoods: number | null;
      /** Order-aligned fee for margin (Finances-preferred + split-estimate fallback). */
      amazonFeePerUnit: number | null;
      /** Raw Product Fees API rollup stored on `products` (optional diagnostics). */
      estimatedAmazonFeeRollup: number | null;
      /** Preview profit at current price (null when missing inputs). */
      expectedProfit: number | null;
      /** Preview ROI% at current price (null when missing inputs). */
      expectedRoiPct: number | null;
      /** Debug: fee used for preview (null when missing). */
      expectedFeePerUnit: number | null;
      /** Debug: cogs used for preview (null when missing). */
      expectedCogsPerUnit: number | null;
    }>;
    total: number;
    page: number;
    pageSize: number;
  }> {
    const userIds = await this.getOrgMemberUserIds(orgId);
    if (userIds.length === 0) {
      const ps = Math.min(100, Math.max(5, Math.floor(Number(opts?.pageSize) || 25)));
      const build =
        (process.env.RENDER_GIT_COMMIT ?? '').trim() ||
        (process.env.VERCEL_GIT_COMMIT_SHA ?? '').trim() ||
        (process.env.GIT_COMMIT_SHA ?? '').trim() ||
        'unknown';
      return { meta: { build }, items: [], total: 0, page: 1, pageSize: ps };
    }
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const activityRows = await (this.prisma as any).orderItem.groupBy({
      by: ['productId'],
      where: { userId: { in: userIds }, marketplace: 'amazon', createdAt: { gte: since } },
      _sum: { quantity: true },
    });
    const unitsByProductId = new Map<string, number>();
    for (const r of activityRows ?? []) {
      const pid = String(r.productId);
      const q = Number(r._sum?.quantity ?? 0);
      unitsByProductId.set(pid, Number.isFinite(q) && q > 0 ? q : 0);
    }

    const selectedRows = await (this.prisma as any).repricerSelectedSku.findMany({
      where: { orgId, enabled: true },
      select: { productId: true },
    });
    const repricerProductIds = new Set<string>(
      (selectedRows ?? []).map((r: { productId: string }) => r.productId),
    );

    const products = await this.prisma.product.findMany({
      where: {
        userId: { in: userIds },
        sku: { not: '' },
        NOT: { sku: { in: ['AMAZON_GENERIC', 'AMAZON_MULTI'] } },
      },
      select: {
        id: true,
        sku: true,
        asin: true,
        title: true,
        imageUrl: true,
        currentListedPrice: true,
        currentListedPriceUpdatedAt: true,
        costOfGoods: true,
        estimatedAmazonFeePerUnit: true,
        estimatedReferralFeePerUnit: true,
        estimatedFbaFeePerUnit: true,
        estimatedDigitalServiceFeePerUnit: true,
        feeEstimateRawJson: true,
        inventory: {
          select: {
            totalQty: true,
            availableQty: true,
            inboundQty: true,
            reservedQty: true,
            issueQty: true,
          },
        },
      },
    });

    const visibleProducts = products.filter(
      (p) => !RepricerService.REPRICER_SYSTEM_SKUS.has(String(p.sku ?? '').trim()),
    );

    const productIds = visibleProducts.map((p) => p.id);
    const financesSnap =
      productIds.length > 0
        ? await this.amazonService.getLatestFinancesFeeSnapshotsForProducts(
            userIds,
            productIds,
          )
        : new Map();
    const feeVat = await this.amazonService.resolveOrgAmazonFeeVatPolicy(orgId);

    const mapped = visibleProducts
      .map((p) => {
        const totalQty = Number((p as any)?.inventory?.totalQty ?? 0);
        const availableQty = Number((p as any)?.inventory?.availableQty ?? 0);
        const inboundQty = Number((p as any)?.inventory?.inboundQty ?? 0);
        const reservedQty = Number((p as any)?.inventory?.reservedQty ?? 0);
        const issueQty = Number((p as any)?.inventory?.issueQty ?? 0);
        const activeUnits30d = unitsByProductId.get(p.id) ?? 0;
        const rollup =
          p.estimatedAmazonFeePerUnit != null ? Number(p.estimatedAmazonFeePerUnit) : null;
        const price =
          p.currentListedPrice != null && Number.isFinite(Number(p.currentListedPrice))
            ? Number(p.currentListedPrice)
            : null;
        const quote = this.sellerFeeQuote(
          price,
          {
            estimatedReferralFeePerUnit: (p as any).estimatedReferralFeePerUnit,
            estimatedFbaFeePerUnit: (p as any).estimatedFbaFeePerUnit,
            estimatedDigitalServiceFeePerUnit: (p as any).estimatedDigitalServiceFeePerUnit,
            estimatedAmazonFeePerUnit: p.estimatedAmazonFeePerUnit,
            feeEstimateRawJson: (p as any).feeEstimateRawJson,
          },
          financesSnap.get(p.id) ?? null,
          feeVat,
        );
        const quoted = price != null ? quote.at(price) : null;
        const alignedSafe =
          quoted != null && Number.isFinite(quoted) && quoted >= 0.01 ? quoted : null;
        const cogsRaw =
          p.costOfGoods != null && Number.isFinite(Number(p.costOfGoods)) && Number(p.costOfGoods) > 0
            ? Number(p.costOfGoods)
            : null;
        const cogs = this.isSuspiciousCogs(cogsRaw, price) ? null : cogsRaw;
        const feeForPreview =
          alignedSafe != null
            ? alignedSafe
            : rollup != null && Number.isFinite(rollup) && rollup >= 0.01
              ? feeVat.includeFeeVat
                ? amountInclVatFromEx(Math.abs(rollup), feeVat.vatRatePct)
                : Math.abs(rollup)
              : null;
        const profit =
          price != null && cogs != null && feeForPreview != null
            ? price - feeForPreview - cogs
            : null;
        const roiPct =
          profit != null && cogs != null && cogs > 0
            ? (profit / cogs) * 100
            : null;

        return {
          productId: p.id,
          sku: p.sku,
          asin: p.asin ?? null,
          title: p.title ?? null,
          imageUrl: p.imageUrl ?? null,
          totalQty: Number.isFinite(totalQty) ? totalQty : 0,
          availableQty: Number.isFinite(availableQty) ? availableQty : 0,
          inboundQty: Number.isFinite(inboundQty) ? inboundQty : 0,
          reservedQty: Number.isFinite(reservedQty) ? reservedQty : 0,
          issueQty: Number.isFinite(issueQty) ? issueQty : 0,
          activeUnits30d,
          currentListedPrice: p.currentListedPrice != null ? Number(p.currentListedPrice) : null,
          currentListedPriceUpdatedAt: (p as any).currentListedPriceUpdatedAt ?? null,
          costOfGoods: cogs,
          amazonFeePerUnit: alignedSafe,
          estimatedAmazonFeeRollup: rollup != null && Number.isFinite(rollup) ? rollup : null,
          expectedProfit:
            profit != null && Number.isFinite(profit) ? Math.round(profit * 100) / 100 : null,
          expectedRoiPct:
            roiPct != null && Number.isFinite(roiPct) ? Math.round(roiPct * 10) / 10 : null,
          expectedFeePerUnit:
            feeForPreview != null && Number.isFinite(feeForPreview)
              ? Math.round(feeForPreview * 100) / 100
              : null,
          expectedCogsPerUnit:
            cogs != null && Number.isFinite(cogs) ? Math.round(cogs * 100) / 100 : null,
        };
      });

    const bySku = new Map<string, (typeof mapped)[number]>();
    for (const row of mapped) {
      const key = row.sku.trim().toLowerCase();
      const prev = bySku.get(key);
      bySku.set(
        key,
        prev ? this.pickRepricerCandidateRow(prev, row, repricerProductIds) : row,
      );
    }
    const listable = [...bySku.values()];

    listable.sort((a, b) => {
      if (b.availableQty !== a.availableQty) return b.availableQty - a.availableQty;
      if (b.activeUnits30d !== a.activeUnits30d) return b.activeUnits30d - a.activeUnits30d;
      return b.totalQty - a.totalQty;
    });

    const asinFilter = new Set(
      (opts?.asins ?? [])
        .map((a) => String(a ?? '').trim().toUpperCase())
        .filter((a) => a.length > 0),
    );
    const q = (opts?.q ?? '').trim().toLowerCase();
    let list = listable;
    if (asinFilter.size > 0) {
      list = list.filter((c) => {
        const asin = String(c.asin ?? '').trim().toUpperCase();
        return asin.length > 0 && asinFilter.has(asin);
      });
    }
    if (q) {
      list = list.filter((c) => {
        return (
          c.sku.toLowerCase().includes(q) ||
          (c.asin ?? '').toLowerCase().includes(q) ||
          (c.title ?? '').toLowerCase().includes(q)
        );
      });
    }

    const total = list.length;
    const page = Math.max(1, Math.floor(Number(opts?.page) || 1));
    const rawPs = Math.floor(Number(opts?.pageSize) || 25);
    const pageSize = Math.min(100, Math.max(5, Number.isFinite(rawPs) ? rawPs : 25));
    const start = (page - 1) * pageSize;
    const items = await this.markBuyBoxWinners(orgId, list.slice(start, start + pageSize));

    const build =
      (process.env.RENDER_GIT_COMMIT ?? '').trim() ||
      (process.env.VERCEL_GIT_COMMIT_SHA ?? '').trim() ||
      (process.env.GIT_COMMIT_SHA ?? '').trim() ||
      'unknown';
    return { meta: { build }, items, total, page, pageSize };
  }

  /** Latest repricer pass: our price is the buy box. */
  private async markBuyBoxWinners<T extends { productId: string }>(
    orgId: string,
    items: T[],
  ): Promise<Array<T & { ownsBuyBox: boolean; lastDecision: string | null }>> {
    if (!items.length) return items.map((item) => ({ ...item, ownsBuyBox: false, lastDecision: null }));
    const ids = items.map((item) => item.productId);
    const logs = await this.prisma.$queryRaw<
      Array<{ product_id: string; prev_price: unknown; next_price: unknown; context: unknown }>
    >(Prisma.sql`
      SELECT DISTINCT ON ("product_id")
        "product_id", "prev_price", "next_price", "context"
      FROM "repricer_logs"
      WHERE "org_id" = ${orgId}
        AND "product_id" IN (${Prisma.join(ids)})
      ORDER BY "product_id", "created_at" DESC
    `);
    const winners = new Set<string>();
    const reasons = new Map<string, string>();
    for (const log of logs ?? []) {
      const ctx = (log.context ?? {}) as { weOwnBuyBox?: boolean; gateReason?: string };
      if (ctx.weOwnBuyBox === true) winners.add(String(log.product_id));
      if (ctx.gateReason) reasons.set(String(log.product_id), String(ctx.gateReason));
    }
    return items.map((item) => ({
      ...item,
      ownsBuyBox: winners.has(item.productId),
      lastDecision: reasons.get(item.productId) ?? null,
    }));
  }

  private money(v: unknown): number | null {
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : null;
  }

  async getSelectedSkus(orgId: string) {
    const rows = await (this.prisma as any).repricerSelectedSku.findMany({
      where: { orgId, enabled: true },
      orderBy: { createdAt: 'asc' },
      include: {
        product: {
          select: { id: true, sku: true, asin: true, title: true, imageUrl: true },
        },
        ruleSet: { select: { id: true, name: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      productId: r.productId,
      sku: r.product.sku,
      asin: r.product.asin ?? null,
      title: r.product.title ?? null,
      imageUrl: r.product.imageUrl ?? null,
      ruleSetId: r.ruleSetId ?? null,
      ruleSetName: r.ruleSet?.name ?? null,
      minListPrice:
        r.minListPrice != null && Number.isFinite(Number(r.minListPrice))
          ? Number(r.minListPrice)
          : null,
      maxListPrice:
        r.maxListPrice != null && Number.isFinite(Number(r.maxListPrice))
          ? Number(r.maxListPrice)
          : null,
      stayHigh: Boolean(r.stayHigh),
      enabled: r.enabled,
      updatedAt: r.updatedAt,
    }));
  }

  /** Pin one SKU to a saved pricing preset. */
  async assignSkuToPreset(orgId: string, productId: string, ruleSetId: string) {
    const pid = productId.trim();
    const rid = ruleSetId.trim();
    if (!pid || !rid) {
      throw new BadRequestException('productId and ruleSetId are required');
    }
    const userIds = await this.getOrgMemberUserIds(orgId);
    const productOk = await this.prisma.product.findFirst({
      where: { id: pid, userId: { in: userIds } },
      select: { id: true },
    });
    if (!productOk) throw new BadRequestException('SKU is not available for your organization');

    const preset = await (this.prisma as any).repricerRuleSet.findFirst({
      where: { id: rid, orgId },
      select: { id: true },
    });
    if (!preset) throw new BadRequestException('Pricing rule not found');

    const existing = await (this.prisma as any).repricerSelectedSku.findUnique({
      where: { orgId_productId: { orgId, productId: pid } },
    });

    await (this.prisma as any).repricerSelectedSku.upsert({
      where: { orgId_productId: { orgId, productId: pid } },
      create: { orgId, productId: pid, ruleSetId: rid, enabled: true },
      update: { ruleSetId: rid, enabled: true },
    });
    await this.clearAutoEnrollOptOut(orgId, [pid]);

    return { ok: true as const, selected: await this.getSelectedSkus(orgId) };
  }

  /** Remove the pricing rule from one SKU and keep it off auto-enrol. */
  async clearSkuPricingRule(orgId: string, productId: string) {
    const pid = productId.trim();
    if (!pid) throw new BadRequestException('productId is required');
    const userIds = await this.getOrgMemberUserIds(orgId);
    const productOk = await this.prisma.product.findFirst({
      where: { id: pid, userId: { in: userIds } },
      select: { id: true },
    });
    if (!productOk) throw new BadRequestException('SKU is not available for your organization');

    await (this.prisma as any).repricerSelectedSku.updateMany({
      where: { orgId, productId: pid },
      data: { ruleSetId: null },
    });
    await this.markAutoEnrollOptOut(orgId, [pid], 'rule_removed');
    return { ok: true as const, selected: await this.getSelectedSkus(orgId) };
  }

  /** Hard list-price floor for one enrolled SKU. The repricer will not go below it. */
  async setSkuMinListPrice(orgId: string, productId: string, minListPriceRaw: unknown) {
    const pid = productId.trim();
    if (!pid) throw new BadRequestException('productId is required');
    const raw = minListPriceRaw == null || minListPriceRaw === '' ? null : Number(minListPriceRaw);
    const floor = raw == null ? null : Math.round(raw * 100) / 100;
    if (floor != null && (!Number.isFinite(floor) || floor <= 0)) {
      throw new BadRequestException('Minimum price must be greater than 0');
    }
    const userIds = await this.getOrgMemberUserIds(orgId);
    const productOk = await this.prisma.product.findFirst({
      where: { id: pid, userId: { in: userIds } },
      select: { id: true },
    });
    if (!productOk) throw new BadRequestException('SKU is not available for your organization');
    const existingMax = await (this.prisma as any).repricerSelectedSku.findUnique({
      where: { orgId_productId: { orgId, productId: pid } },
      select: { maxListPrice: true },
    });
    const max = existingMax?.maxListPrice != null ? Number(existingMax.maxListPrice) : null;
    if (floor != null && max != null && Number.isFinite(max) && floor > max + 0.001) {
      throw new BadRequestException(`Minimum price must be at most the maximum of ${max.toFixed(2)}`);
    }
    await (this.prisma as any).repricerSelectedSku.upsert({
      where: { orgId_productId: { orgId, productId: pid } },
      create: { orgId, productId: pid, ruleSetId: null, enabled: true, minListPrice: floor },
      update: { enabled: true, minListPrice: floor },
    });
    return { ok: true as const, minListPrice: floor, selected: await this.getSelectedSkus(orgId) };
  }

  /** Hard list-price ceiling for one SKU. Repricing will not go above it. */
  async setSkuMaxListPrice(orgId: string, productId: string, maxListPriceRaw: unknown) {
    const pid = productId.trim();
    if (!pid) throw new BadRequestException('productId is required');
    const raw = maxListPriceRaw == null || maxListPriceRaw === '' ? null : Number(maxListPriceRaw);
    const cap = raw == null ? null : Math.round(raw * 100) / 100;
    if (cap != null && (!Number.isFinite(cap) || cap <= 0)) {
      throw new BadRequestException('Maximum price must be greater than 0');
    }
    const userIds = await this.getOrgMemberUserIds(orgId);
    const productOk = await this.prisma.product.findFirst({
      where: { id: pid, userId: { in: userIds } },
      select: { id: true },
    });
    if (!productOk) throw new BadRequestException('SKU is not available for your organization');
    const existing = await (this.prisma as any).repricerSelectedSku.findUnique({
      where: { orgId_productId: { orgId, productId: pid } },
      select: { minListPrice: true },
    });
    const min = existing?.minListPrice != null ? Number(existing.minListPrice) : null;
    if (cap != null && min != null && Number.isFinite(min) && cap + 0.001 < min) {
      throw new BadRequestException(`Maximum price must be at least the minimum of ${min.toFixed(2)}`);
    }
    await (this.prisma as any).repricerSelectedSku.upsert({
      where: { orgId_productId: { orgId, productId: pid } },
      create: { orgId, productId: pid, ruleSetId: null, enabled: true, maxListPrice: cap },
      update: { enabled: true, maxListPrice: cap },
    });
    return { ok: true as const, maxListPrice: cap, selected: await this.getSelectedSkus(orgId) };
  }

  /** Keep this SKU high instead of matching the Buy Box. */
  async setSkuStayHigh(orgId: string, productId: string, stayHighRaw: unknown) {
    const pid = productId.trim();
    if (!pid) throw new BadRequestException('productId is required');
    const stayHigh = stayHighRaw === true;
    const userIds = await this.getOrgMemberUserIds(orgId);
    const productOk = await this.prisma.product.findFirst({
      where: { id: pid, userId: { in: userIds } },
      select: { id: true },
    });
    if (!productOk) throw new BadRequestException('SKU is not available for your organization');
    await (this.prisma as any).repricerSelectedSku.upsert({
      where: { orgId_productId: { orgId, productId: pid } },
      create: { orgId, productId: pid, ruleSetId: null, enabled: true, stayHigh },
      update: { enabled: true, stayHigh },
    });
    return { ok: true as const, stayHigh, selected: await this.getSelectedSkus(orgId) };
  }

  /**
   * Push a fixed list price to Amazon now. Only allowed when this SKU and its ASIN
   * have no pricing rule, so it cannot fight the repricer.
   */
  async pushFixedListPrice(orgId: string, productId: string, priceRaw: unknown) {
    const pid = productId.trim();
    const price = Math.round(Number(priceRaw) * 100) / 100;
    if (!pid || !Number.isFinite(price) || price <= 0) {
      throw new BadRequestException('Enter a price greater than 0');
    }
    const userIds = await this.getOrgMemberUserIds(orgId);
    const product = await this.prisma.product.findFirst({
      where: { id: pid, userId: { in: userIds } },
      select: { id: true, sku: true, asin: true, productType: true, currentListedPrice: true },
    });
    if (!product) throw new BadRequestException('SKU is not available for your organization');
    const siblings = product.asin
      ? await this.prisma.product.findMany({
          where: { userId: { in: userIds }, asin: { equals: product.asin, mode: 'insensitive' } },
          select: { id: true },
        })
      : [{ id: product.id }];
    const ruled = await (this.prisma as any).repricerSelectedSku.findFirst({
      where: {
        orgId,
        productId: { in: siblings.map((s) => s.id) },
        enabled: true,
        ruleSetId: { not: null },
      },
      select: { id: true },
    });
    if (ruled) {
      throw new BadRequestException(
        'This ASIN has a pricing rule. Remove the rule before setting a fixed price.',
      );
    }
    const own = await (this.prisma as any).repricerSelectedSku.findUnique({
      where: { orgId_productId: { orgId, productId: pid } },
      select: { minListPrice: true },
    });
    const min = own?.minListPrice != null ? Number(own.minListPrice) : null;
    if (min != null && Number.isFinite(min) && price + 0.001 < min) {
      throw new BadRequestException(`Price is below this SKU's minimum of ${min.toFixed(2)}`);
    }
    const ownMax = await (this.prisma as any).repricerSelectedSku.findUnique({
      where: { orgId_productId: { orgId, productId: pid } },
      select: { maxListPrice: true },
    });
    const max = ownMax?.maxListPrice != null ? Number(ownMax.maxListPrice) : null;
    if (max != null && Number.isFinite(max) && price > max + 0.001) {
      throw new BadRequestException(`Price is above this SKU's maximum of ${max.toFixed(2)}`);
    }
    const ctx = await this.amazonService.getOrgAmazonSpApiListingContext(orgId);
    if (!ctx.sellerId) {
      throw new BadRequestException('Amazon seller ID is missing, so the price was not sent');
    }
    await this.patchAmazonListingPrice(
      ctx.credentials,
      ctx.sellerId,
      String(product.sku),
      price,
      product.productType,
      { orgId, asin: product.asin },
    );
    const now = new Date();
    await this.prisma.product.update({
      where: { id: product.id },
      data: { currentListedPrice: price as any, currentListedPriceUpdatedAt: now } as any,
    });
    await (this.prisma as any).repricerLog.create({
      data: {
        orgId,
        productId: product.id,
        sku: String(product.sku),
        kind: 'decision',
        message: `Fixed price pushed to Amazon ${
          product.currentListedPrice != null ? Number(product.currentListedPrice).toFixed(2) : '—'
        } → ${price.toFixed(2)} (no pricing rule).`,
        prevPrice: product.currentListedPrice != null ? Number(product.currentListedPrice) : null,
        nextPrice: price,
        context: { fixedPrice: true },
      },
    });
    await this.markAutoEnrollOptOut(orgId, [pid], 'fixed_price');
    return { ok: true as const, price, selected: await this.getSelectedSkus(orgId) };
  }

  private async productsForOrgAsin(orgId: string, asinRaw: string) {
    const asin = asinRaw.trim().toUpperCase();
    if (!/^[A-Z0-9]{10}$/.test(asin)) {
      throw new BadRequestException('A valid ASIN is required');
    }
    const userIds = await this.getOrgMemberUserIds(orgId);
    const products = await this.prisma.product.findMany({
      where: {
        userId: { in: userIds },
        asin: { equals: asin, mode: 'insensitive' },
      },
      select: { id: true, sku: true, asin: true },
    });
    return { asin, products };
  }

  /** Rule + hard floor currently stored for an ASIN (any enrolled SKU). */
  async getAsinRepricer(orgId: string, asinRaw: string) {
    const { asin, products } = await this.productsForOrgAsin(orgId, asinRaw);
    if (products.length === 0) {
      return {
        asin,
        ruleSetId: null as string | null,
        ruleSetName: null as string | null,
        minListPrice: null as number | null,
        skuCount: 0,
      };
    }
    const row = await (this.prisma as any).repricerSelectedSku.findFirst({
      where: {
        orgId,
        productId: { in: products.map((p) => p.id) },
        ruleSetId: { not: null },
      },
      orderBy: { updatedAt: 'desc' },
      include: { ruleSet: { select: { id: true, name: true } } },
    });
    const minRaw = row?.minListPrice != null ? Number(row.minListPrice) : null;
    return {
      asin,
      ruleSetId: row?.ruleSetId ?? null,
      ruleSetName: row?.ruleSet?.name ?? null,
      minListPrice: minRaw != null && Number.isFinite(minRaw) ? minRaw : null,
      skuCount: products.length,
    };
  }

  /**
   * Enrol every SKU of this ASIN on a saved rule, with a hard list-price floor
   * that only this ASIN uses (the rule's own floor still applies if it is higher).
   */
  async applyAsinRepricer(
    orgId: string,
    asinRaw: string,
    ruleSetId: string,
    minListPriceRaw: unknown,
  ) {
    const rid = ruleSetId.trim();
    if (!rid) throw new BadRequestException('ruleSetId is required');
    const minListPrice = Number(minListPriceRaw);
    if (!Number.isFinite(minListPrice) || minListPrice <= 0) {
      throw new BadRequestException('Minimum hard price must be greater than 0');
    }
    const floor = Math.round(minListPrice * 100) / 100;

    let { asin, products } = await this.productsForOrgAsin(orgId, asinRaw);
    if (products.length === 0) {
      try {
        await this.amazonService.lookupAsinForPurchase(orgId, undefined, asin);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.logger.warn(
          `[applyAsinRepricer] live listing pull failed for ${asin}: ${msg}`,
        );
      }
      products = (await this.productsForOrgAsin(orgId, asin)).products;
    }
    if (products.length === 0) {
      throw new BadRequestException(
        `ASIN ${asin} is not on your Seller Central account yet. If you just created the listing, try again in a few seconds.`,
      );
    }
    const preset = await (this.prisma as any).repricerRuleSet.findFirst({
      where: { id: rid, orgId },
      select: { id: true, name: true },
    });
    if (!preset) throw new BadRequestException('Pricing rule not found');

    for (const product of products) {
      await (this.prisma as any).repricerSelectedSku.upsert({
        where: { orgId_productId: { orgId, productId: product.id } },
        create: {
          orgId,
          productId: product.id,
          ruleSetId: rid,
          minListPrice: floor,
          enabled: true,
        },
        update: { ruleSetId: rid, minListPrice: floor, enabled: true },
      });
    }
    await this.clearAutoEnrollOptOut(
      orgId,
      products.map((p) => p.id),
    );

    return {
      ok: true as const,
      asin,
      ruleSetId: String(preset.id),
      ruleSetName: preset.name ?? null,
      minListPrice: floor,
      skuCount: products.length,
    };
  }

  /** Remove SKU from the repricer cohort. */
  async unassignSkuFromPreset(orgId: string, productId: string) {
    const pid = productId.trim();
    if (!pid) throw new BadRequestException('productId is required');

    const userIds = await this.getOrgMemberUserIds(orgId);
    const productOk = await this.prisma.product.findFirst({
      where: { id: pid, userId: { in: userIds } },
      select: { id: true },
    });
    if (!productOk) throw new BadRequestException('SKU is not available for your organization');

    const existing = await (this.prisma as any).repricerSelectedSku.findUnique({
      where: { orgId_productId: { orgId, productId: pid } },
    });
    await this.markAutoEnrollOptOut(orgId, [pid], 'removed_from_repricer');
    if (!existing) {
      // Nothing to unassign.
      return { ok: true as const, selected: await this.getSelectedSkus(orgId) };
    }

    await (this.prisma as any).repricerSelectedSku.delete({
      where: { orgId_productId: { orgId, productId: pid } },
    });

    return { ok: true as const, selected: await this.getSelectedSkus(orgId) };
  }

  private async markAutoEnrollSeen(orgId: string, productIds: string[], at = new Date()) {
    const ids = [...new Set(productIds.map((id) => String(id).trim()).filter(Boolean))];
    if (!ids.length) return;
    await (this.prisma as any).repricerAutoEnrollLog.createMany({
      data: ids.map((productId) => ({
        orgId,
        productId,
        firstEnrolledAt: at,
      })),
      skipDuplicates: true,
    });
  }

  private async markAutoEnrollOptOut(
    orgId: string,
    productIds: string[],
    reason: 'rule_removed' | 'fixed_price' | 'removed_from_repricer',
  ) {
    const ids = [...new Set(productIds.map((id) => String(id).trim()).filter(Boolean))];
    if (!ids.length) return;
    const now = new Date();
    for (const productId of ids) {
      await (this.prisma as any).repricerAutoEnrollLog.upsert({
        where: { orgId_productId: { orgId, productId } },
        create: {
          orgId,
          productId,
          firstEnrolledAt: now,
          optedOutAt: now,
          reason,
        },
        update: { optedOutAt: now, reason },
      });
    }
  }

  private async clearAutoEnrollOptOut(orgId: string, productIds: string[]) {
    const ids = [...new Set(productIds.map((id) => String(id).trim()).filter(Boolean))];
    if (!ids.length) return;
    const now = new Date();
    for (const productId of ids) {
      await (this.prisma as any).repricerAutoEnrollLog.upsert({
        where: { orgId_productId: { orgId, productId } },
        create: {
          orgId,
          productId,
          firstEnrolledAt: now,
          optedOutAt: null,
          reason: null,
        },
        update: { optedOutAt: null, reason: null },
      });
    }
  }

  private static readonly REPRICER_AUTO_ENROLL_SYSTEM_SKUS = new Set([
    'AMAZON_GENERIC',
    'AMAZON_MULTI',
  ]);

  /** Resolve pricing preset for auto-enrolment (env name hint or "15% 6 months" style). */
  private async resolveAutoEnrollRuleSet(orgId: string) {
    const hint = (process.env.REPRICER_AUTO_ENROLL_RULE_NAME ?? '15% 6 months').trim();
    if (!hint) return null;
    const rows = await (this.prisma as any).repricerRuleSet.findMany({
      where: { orgId },
      orderBy: { updatedAt: 'desc' },
    });
    if (!rows?.length) return null;
    const hintLower = hint.toLowerCase();
    const exact = rows.find((r: { name?: string }) =>
      String(r.name ?? '')
        .trim()
        .toLowerCase() === hintLower,
    );
    if (exact) return exact;
    const contains = rows.find((r: { name?: string }) =>
      String(r.name ?? '')
        .toLowerCase()
        .includes(hintLower),
    );
    if (contains) return contains;
    const fuzzy = rows.find((r: { name?: string; rule1MinRoiPct?: unknown }) => {
      const n = String(r.name ?? '').toLowerCase();
      const roi = r.rule1MinRoiPct != null ? Number(r.rule1MinRoiPct) : null;
      return (
        (n.includes('15') || roi === 15) &&
        (n.includes('6 month') || n.includes('6m') || n.includes('6 m'))
      );
    });
    return fuzzy ?? null;
  }

  /**
   * After FBA inventory sync: a SKU with available stock is auto-enrolled once.
   * Later rule removal or "Remove from repricer" is permanent until the user assigns a rule.
   * Uses {@link resolveAutoEnrollRuleSet} (default name hint: "15% 6 months").
   * Opt out: REPRICER_AUTO_ENROLL_IN_STOCK=false
   */
  async autoEnrollNewInStockSkus(
    orgId: string,
    opts?: { onlyProductIds?: string[] },
  ): Promise<{
    ok: boolean;
    enrolled: number;
    ruleSetId: string | null;
    ruleSetName: string | null;
  }> {
    const raw = (process.env.REPRICER_AUTO_ENROLL_IN_STOCK ?? 'true').toLowerCase();
    if (['0', 'false', 'no', 'off'].includes(raw)) {
      return { ok: true, enrolled: 0, ruleSetId: null, ruleSetName: null };
    }

    const onlyIds = [...new Set((opts?.onlyProductIds ?? []).map((id) => String(id).trim()).filter(Boolean))];

    const ruleSet = await this.resolveAutoEnrollRuleSet(orgId);
    if (!ruleSet) {
      this.logger.warn(
        `[autoEnroll] org ${orgId.slice(0, 8)}… — no matching pricing rule (set REPRICER_AUTO_ENROLL_RULE_NAME or create "15% 6 months")`,
      );
      return { ok: true, enrolled: 0, ruleSetId: null, ruleSetName: null };
    }

    const userIds = await this.getOrgMemberUserIds(orgId);
    if (!userIds.length) {
      return { ok: true, enrolled: 0, ruleSetId: ruleSet.id, ruleSetName: ruleSet.name };
    }

    const already = await (this.prisma as any).repricerSelectedSku.findMany({
      where: {
        orgId,
        ...(onlyIds.length ? { productId: { in: onlyIds } } : {}),
      },
      select: { productId: true, ruleSetId: true },
    });
    const hasAnyRepricerRow = new Set<string>(
      (already ?? []).map((r: { productId: string }) => String(r.productId)),
    );

    const seenRows = await (this.prisma as any).repricerAutoEnrollLog.findMany({
      where: {
        orgId,
        ...(onlyIds.length ? { productId: { in: onlyIds } } : {}),
      },
      select: { productId: true },
    });
    const alreadySeen = new Set<string>(
      (seenRows ?? []).map((r: { productId: string }) => String(r.productId)),
    );

    const candidates = await this.prisma.product.findMany({
      where: {
        ...(onlyIds.length ? { id: { in: onlyIds } } : {}),
        userId: { in: userIds },
        sku: { not: '' },
        NOT: { sku: { in: [...RepricerService.REPRICER_AUTO_ENROLL_SYSTEM_SKUS] } },
        asin: { not: null },
        inventory: { availableQty: { gt: 0 } },
      },
      select: { id: true, sku: true, asin: true },
    });

    const eligible = candidates.filter((p) => {
      const sku = String(p.sku ?? '').trim();
      const asin = String(p.asin ?? '').trim();
      if (!sku || RepricerService.REPRICER_AUTO_ENROLL_SYSTEM_SKUS.has(sku)) return false;
      return asin.length > 0;
    });
    const skipped = eligible.filter((p) => !hasAnyRepricerRow.has(p.id) && alreadySeen.has(p.id));
    if (skipped.length > 0) {
      this.logger.log(`[autoEnroll] skipped ${skipped.length} SKU(s): previously enrolled/opted out`);
    }

    const toEnroll = eligible.filter((p) => !hasAnyRepricerRow.has(p.id) && !alreadySeen.has(p.id));

    if (toEnroll.length === 0) {
      return {
        ok: true,
        enrolled: 0,
        ruleSetId: ruleSet.id,
        ruleSetName: ruleSet.name ?? null,
      };
    }

    // Insert-only: never overwrite an existing repricer row or reassign a rule.
    await (this.prisma as any).repricerSelectedSku.createMany({
      data: toEnroll.map((p) => ({
        orgId,
        productId: p.id,
        ruleSetId: String(ruleSet.id),
        enabled: true,
      })),
      skipDuplicates: true,
    });
    await this.markAutoEnrollSeen(
      orgId,
      toEnroll.map((p) => p.id),
    );

    this.logger.log(
      `[autoEnroll] org ${orgId.slice(0, 8)}… enrolled ${toEnroll.length} newly in-stock SKU(s) (no prior rule) → "${ruleSet.name}"`,
    );

    return {
      ok: true,
      enrolled: toEnroll.length,
      ruleSetId: ruleSet.id,
      ruleSetName: ruleSet.name ?? null,
    };
  }

  async setSelectedSkus(orgId: string, productIds: string[]) {
    const unique = [...new Set(productIds.map((s) => s.trim()).filter(Boolean))];
    const userIds = await this.getOrgMemberUserIds(orgId);
    const okCount = await this.prisma.product.count({
      where: { id: { in: unique }, userId: { in: userIds } },
    });
    if (okCount !== unique.length) {
      throw new Error('One or more selected SKUs are not available for your org');
    }
    const active = await (this.prisma as any).repricerRuleSet.findFirst({
      where: { orgId, isActive: true },
      orderBy: { updatedAt: 'desc' },
      select: { id: true },
    });
    if (!active) {
      throw new Error('No active pricing preset — create one and set it as active first');
    }
    const ruleSetId = String(active.id);
    const keptFloors = await (this.prisma as any).repricerSelectedSku.findMany({
      where: { orgId, productId: { in: unique } },
      select: { productId: true, minListPrice: true, maxListPrice: true, stayHigh: true },
    });
    const floorByProduct = new Map<string, unknown>(
      (keptFloors ?? []).map((r: { productId: string; minListPrice: unknown }) => [
        String(r.productId),
        r.minListPrice,
      ]),
    );
    const capByProduct = new Map<string, unknown>(
      (keptFloors ?? []).map((r: { productId: string; maxListPrice: unknown }) => [
        String(r.productId),
        r.maxListPrice,
      ]),
    );
    const stayHighByProduct = new Map<string, boolean>(
      (keptFloors ?? []).map((r: { productId: string; stayHigh?: boolean }) => [
        String(r.productId),
        Boolean(r.stayHigh),
      ]),
    );
    const previous = await (this.prisma as any).repricerSelectedSku.findMany({
      where: { orgId },
      select: { productId: true },
    });
    const keep = new Set(unique);
    const dropped = (previous ?? [])
      .map((r: { productId: string }) => String(r.productId))
      .filter((pid: string) => !keep.has(pid));
    await this.markAutoEnrollOptOut(orgId, dropped, 'removed_from_repricer');
    await (this.prisma as any).repricerSelectedSku.deleteMany({ where: { orgId } });
    if (unique.length === 0) return { ok: true, selected: [] as any[] };
    await (this.prisma as any).repricerSelectedSku.createMany({
      data: unique.map((pid) => ({
        orgId,
        productId: pid,
        ruleSetId,
        enabled: true,
        minListPrice: floorByProduct.get(pid) ?? null,
        maxListPrice: capByProduct.get(pid) ?? null,
        stayHigh: stayHighByProduct.get(pid) ?? false,
      })),
      skipDuplicates: true,
    });
    await this.clearAutoEnrollOptOut(orgId, unique);
    return { ok: true, selected: await this.getSelectedSkus(orgId) };
  }

  private serializeRuleRow(row: any) {
    const num = (v: unknown) =>
      v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null;
    const dec = (v: unknown) => num(v);
    const jsonIds = (v: unknown) => (Array.isArray(v) ? v.map((s) => String(s)) : []);
    return {
      id: row.id,
      name: row.name,
      isActive: Boolean(row.isActive),
      chainAfterDays: row.chainAfterDays != null ? Number(row.chainAfterDays) : null,
      followUpRuleSetId: row.followUpRuleSetId ?? null,
      rule1: {
        label: row.rule1Label ?? '',
        priceReference:
          String(row.rule1PriceReference ?? 'buy_box').toLowerCase() === 'best_offer'
            ? 'best_offer'
            : String(row.rule1PriceReference ?? 'buy_box').toLowerCase() === 'next_best_offer'
              ? 'next_best_offer'
              : 'buy_box',
        minProfit: dec(row.rule1MinProfit),
        maxProfit: dec(row.rule1MaxProfit),
        minListPrice: dec(row.rule1MinListPrice),
        maxListPrice: dec(row.rule1MaxListPrice),
        minRoiPct: dec(row.rule1MinRoiPct),
        maxRoiPct: dec(row.rule1MaxRoiPct),
        endsAt: row.rule1EndsAt ? new Date(row.rule1EndsAt).toISOString() : null,
        strategy: row.rule1Strategy ?? '',
        beatType: row.rule1BeatType ?? '',
        beatValue: dec(row.rule1BeatValue),
        onlyWhenBuyBoxFba: Boolean(row.rule1OnlyWhenBuyBoxFba),
        ignoreAmazon: Boolean(row.rule1IgnoreAmazon),
        ignoreFbm: Boolean(row.rule1IgnoreFbm),
        ignoreSellerViewsEnabled: Boolean(row.rule1IgnoreSellerViewsEnabled),
        ignoreSellerViewsBelow:
          row.rule1IgnoreSellerViewsBelow != null ? Number(row.rule1IgnoreSellerViewsBelow) : null,
        ignoreSellerIds: jsonIds(row.rule1IgnoreSellerIds),
        minSellerFeedbackPct: dec(row.rule1MinSellerFeedbackPct),
        cooldownMinutes: row.rule1CooldownMinutes != null ? Number(row.rule1CooldownMinutes) : null,
        smartDelayEnabled: Boolean(row.rule1SmartDelayEnabled),
      },
      rule2: {
        label: row.rule2Label ?? '',
        priceReference:
          String(row.rule2PriceReference ?? 'buy_box').toLowerCase() === 'best_offer'
            ? 'best_offer'
            : String(row.rule2PriceReference ?? 'buy_box').toLowerCase() === 'next_best_offer'
              ? 'next_best_offer'
              : 'buy_box',
        minProfit: dec(row.rule2MinProfit),
        maxProfit: dec(row.rule2MaxProfit),
        minRoiPct: dec(row.rule2MinRoiPct),
        maxRoiPct: dec(row.rule2MaxRoiPct),
        endsAt: row.rule2EndsAt ? new Date(row.rule2EndsAt).toISOString() : null,
        strategy: row.rule2Strategy ?? '',
        beatType: row.rule2BeatType ?? '',
        beatValue: dec(row.rule2BeatValue),
        onlyWhenBuyBoxFba: Boolean(row.rule2OnlyWhenBuyBoxFba),
        ignoreAmazon: Boolean(row.rule2IgnoreAmazon),
        ignoreFbm: Boolean(row.rule2IgnoreFbm),
        ignoreSellerViewsEnabled: Boolean(row.rule2IgnoreSellerViewsEnabled),
        ignoreSellerViewsBelow:
          row.rule2IgnoreSellerViewsBelow != null ? Number(row.rule2IgnoreSellerViewsBelow) : null,
        ignoreSellerIds: jsonIds(row.rule2IgnoreSellerIds),
        minSellerFeedbackPct: dec(row.rule2MinSellerFeedbackPct),
        cooldownMinutes: row.rule2CooldownMinutes != null ? Number(row.rule2CooldownMinutes) : null,
        smartDelayEnabled: Boolean(row.rule2SmartDelayEnabled),
      },
      updatedAt: row.updatedAt,
    };
  }

  /** All saved presets for the org + which one is applied to repricing (isActive). */
  async getRuleLibrary(orgId: string) {
    const rows = await (this.prisma as any).repricerRuleSet.findMany({
      where: { orgId },
      orderBy: { updatedAt: 'desc' },
    });
    const active = rows.find((r: any) => r.isActive);
    const countRows = await (this.prisma as any).repricerSelectedSku.groupBy({
      by: ['ruleSetId'],
      where: { orgId, enabled: true, ruleSetId: { not: null } },
      _count: { _all: true },
    });
    const counts = new Map<string, number>();
    for (const c of countRows ?? []) {
      if (c.ruleSetId) counts.set(String(c.ruleSetId), c._count._all);
    }
    return {
      presets: rows.map((r: any) => ({
        ...this.serializeRuleRow(r),
        assignedSkuCount: counts.get(String(r.id)) ?? 0,
      })),
      activePresetId: active?.id ?? null,
    };
  }

  /** @deprecated use getRuleLibrary */
  async getRuleSet(orgId: string) {
    const lib = await this.getRuleLibrary(orgId);
    return lib.presets.find((p: any) => p.id === lib.activePresetId) ?? lib.presets[0] ?? null;
  }

  async renameActivePreset(orgId: string, name: string) {
    const active = await (this.prisma as any).repricerRuleSet.findFirst({
      where: { orgId, isActive: true },
      orderBy: { updatedAt: 'desc' },
    });
    if (!active) return { ok: false as const };
    const row = await (this.prisma as any).repricerRuleSet.update({
      where: { id: active.id },
      data: { name: name.slice(0, 80) },
    });
    return this.serializeRuleRow(row);
  }

  async applyRulePreset(orgId: string, presetId: string) {
    const row = await (this.prisma as any).repricerRuleSet.findFirst({
      where: { id: presetId, orgId },
    });
    if (!row) throw new BadRequestException('Pricing rule not found');
    await (this.prisma as any).repricerRuleSet.updateMany({
      where: { orgId, NOT: { id: presetId } },
      data: { isActive: false },
    });
    await (this.prisma as any).repricerRuleSet.update({
      where: { id: presetId },
      data: { isActive: true },
    });
    const lib = await this.getRuleLibrary(orgId);
    return { ok: true as const, activePresetId: lib.activePresetId };
  }

  async deleteRulePreset(orgId: string, presetId: string) {
    const rid = presetId.trim();
    if (!rid) throw new BadRequestException('presetId is required');

    const row = await (this.prisma as any).repricerRuleSet.findFirst({
      where: { id: rid, orgId },
      select: { id: true, isActive: true },
    });
    if (!row) throw new BadRequestException('Pricing rule not found');

    // Drop SKUs from the repricer cohort that used this preset (same as unassign; frees slots).
    const dropped = await (this.prisma as any).repricerSelectedSku.findMany({
      where: { orgId, ruleSetId: rid },
      select: { productId: true },
    });
    await this.markAutoEnrollOptOut(
      orgId,
      (dropped ?? []).map((r: { productId: string }) => String(r.productId)),
      'rule_removed',
    );
    await (this.prisma as any).repricerSelectedSku.deleteMany({
      where: { orgId, ruleSetId: rid },
    });

    await (this.prisma as any).repricerRuleSet.delete({
      where: { id: rid },
    });

    // If we deleted the active preset, promote another preset (most recently updated) as active.
    if (row.isActive) {
      const next = await (this.prisma as any).repricerRuleSet.findFirst({
        where: { orgId },
        orderBy: { updatedAt: 'desc' },
        select: { id: true },
      });
      if (next?.id) {
        await (this.prisma as any).repricerRuleSet.updateMany({
          where: { orgId, NOT: { id: next.id } },
          data: { isActive: false },
        });
        await (this.prisma as any).repricerRuleSet.update({
          where: { id: next.id },
          data: { isActive: true },
        });
      }
    }

    const lib = await this.getRuleLibrary(orgId);
    return { ok: true as const, activePresetId: lib.activePresetId };
  }

  private validateRuleBlock(r?: {
    priceReference?: string | null;
    minProfit?: number | null;
    maxProfit?: number | null;
    minListPrice?: number | null;
    maxListPrice?: number | null;
    minRoiPct?: number | null;
    maxRoiPct?: number | null;
    endsAt?: string | null;
    strategy?: string | null;
    beatType?: string | null;
    beatValue?: number | null;
    onlyWhenBuyBoxFba?: boolean | null;
    ignoreAmazon?: boolean | null;
    ignoreFbm?: boolean | null;
    ignoreSellerViewsEnabled?: boolean | null;
    ignoreSellerViewsBelow?: number | null;
    ignoreSellerIds?: string[] | null;
    minSellerFeedbackPct?: number | null;
    cooldownMinutes?: number | null;
    smartDelayEnabled?: boolean | null;
  }) {
    const minProfit = r?.minProfit ?? null;
    const maxProfit = r?.maxProfit ?? null;
    const minRoi = r?.minRoiPct ?? null;
    const maxRoi = r?.maxRoiPct ?? null;
    if (minProfit != null && !Number.isFinite(minProfit)) {
      throw new Error('Minimum profit must be a number');
    }
    if (maxProfit != null && !Number.isFinite(maxProfit)) {
      throw new Error('Maximum profit must be a number');
    }
    if (minProfit != null && maxProfit != null && maxProfit < minProfit) {
      throw new Error('Maximum profit must be greater than or equal to Minimum profit');
    }
    const minList = r?.minListPrice ?? null;
    const maxList = r?.maxListPrice ?? null;
    if (minList != null && (!Number.isFinite(minList) || minList < 0)) {
      throw new Error('Minimum price must be a non-negative number');
    }
    if (maxList != null && (!Number.isFinite(maxList) || maxList < 0)) {
      throw new Error('Maximum price must be a non-negative number');
    }
    if (minList != null && maxList != null && maxList < minList) {
      throw new Error('Maximum price must be greater than or equal to Minimum price');
    }
    const checkPct = (n: number, label: string) => {
      if (!Number.isFinite(n) || n < -5000 || n > 5000) {
        throw new Error(`${label} must be between -5000 and 5000`);
      }
    };
    if (minRoi != null) checkPct(minRoi, 'Minimum ROI %');
    if (maxRoi != null) checkPct(maxRoi, 'Maximum ROI %');
    if (minRoi != null && maxRoi != null && maxRoi < minRoi) {
      throw new Error('Maximum ROI % must be greater than or equal to Minimum ROI %');
    }
    const endsAt = r?.endsAt ? new Date(r.endsAt) : null;
    if (r?.endsAt && Number.isNaN(endsAt?.getTime() ?? NaN)) {
      throw new Error('Rule end date is invalid');
    }
    const pref = String(r?.priceReference ?? 'buy_box').trim().toLowerCase();
    if (pref && !['buy_box', 'best_offer', 'next_best_offer'].includes(pref)) {
      throw new Error('Price reference must be buy_box, best_offer, or next_best_offer');
    }
      const strat = (r?.strategy ?? '').trim();
      if (
        strat &&
        !['match_buy_box', 'beat_buy_box', 'stay_above_buy_box', 'no_buy_box'].includes(strat)
      ) {
        throw new Error('Strategy is invalid');
      }
    const beatType = (r?.beatType ?? '').trim();
    if (beatType && !['amount', 'percent'].includes(beatType)) {
      throw new Error('Beat type is invalid');
    }
    const beatValue = r?.beatValue ?? null;
    if (beatValue != null && (!Number.isFinite(beatValue) || beatValue < 0)) {
      throw new Error('Beat value must be a non-negative number');
    }
    const fb = r?.minSellerFeedbackPct ?? null;
    if (fb != null && (!Number.isFinite(fb) || fb < 0 || fb > 100)) {
      throw new Error('Minimum seller feedback % must be between 0 and 100');
    }
    const cd = r?.cooldownMinutes ?? null;
    if (cd != null && (!Number.isFinite(cd) || cd < 0 || cd > 7 * 24 * 60)) {
      throw new Error('Cooldown minutes is invalid');
    }
    if (r?.ignoreSellerViewsEnabled) {
      const v = r?.ignoreSellerViewsBelow;
      if (v == null || !Number.isFinite(v) || v < 0 || v > 1_000_000_000) {
        throw new Error('When ignoring sellers by reviews, enter a valid review threshold (0 or higher)');
      }
    }
  }

  async upsertRuleSet(
    orgId: string,
    data: {
      id?: string;
      name?: string;
      setAsActive?: boolean;
      chainAfterDays?: number | null;
      followUpRuleSetId?: string | null;
      rule1?: Record<string, unknown>;
      rule2?: Record<string, unknown>;
    },
  ) {
    return this.saveRuleSet(orgId, data);
  }

  async saveRuleSet(
    orgId: string,
    data: {
      id?: string;
      name?: string;
      setAsActive?: boolean;
      chainAfterDays?: number | null;
      followUpRuleSetId?: string | null;
      rule1?: {
        label?: string | null;
        priceReference?: string | null;
        minProfit?: number | null;
        maxProfit?: number | null;
        minListPrice?: number | null;
        maxListPrice?: number | null;
        minRoiPct?: number | null;
        maxRoiPct?: number | null;
        endsAt?: string | null;
        strategy?: string | null;
        beatType?: string | null;
        beatValue?: number | null;
        onlyWhenBuyBoxFba?: boolean | null;
        ignoreAmazon?: boolean | null;
        ignoreFbm?: boolean | null;
        ignoreSellerViewsEnabled?: boolean | null;
        ignoreSellerViewsBelow?: number | null;
        ignoreSellerIds?: string[] | null;
        minSellerFeedbackPct?: number | null;
        cooldownMinutes?: number | null;
        smartDelayEnabled?: boolean | null;
      };
      rule2?: {
        label?: string | null;
        priceReference?: string | null;
        minProfit?: number | null;
        maxProfit?: number | null;
        minListPrice?: number | null;
        maxListPrice?: number | null;
        minRoiPct?: number | null;
        maxRoiPct?: number | null;
        endsAt?: string | null;
        strategy?: string | null;
        beatType?: string | null;
        beatValue?: number | null;
        onlyWhenBuyBoxFba?: boolean | null;
        ignoreAmazon?: boolean | null;
        ignoreFbm?: boolean | null;
        ignoreSellerViewsEnabled?: boolean | null;
        ignoreSellerViewsBelow?: number | null;
        ignoreSellerIds?: string[] | null;
        minSellerFeedbackPct?: number | null;
        cooldownMinutes?: number | null;
        smartDelayEnabled?: boolean | null;
      };
    },
  ) {
    this.validateRuleBlock(data.rule1);
    this.validateRuleBlock(data.rule2);

    const toDate = (s?: string | null) => (s ? new Date(s) : null);
    const toBool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);
    const toStr = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const toNumOrNull = (v: unknown) => {
      if (v == null) return null;
      const n = typeof v === 'number' ? v : Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const toIgnoreSellerIds = (v: unknown) => {
      if (!Array.isArray(v)) return null;
      const out = v.map((s) => String(s).trim()).filter(Boolean).slice(0, 50);
      return out.length ? out : null;
    };
    const toPriceRef = (v: unknown) => {
      const s = String(v ?? 'buy_box').trim().toLowerCase();
      if (s === 'best_offer') return 'best_offer';
      if (s === 'next_best_offer') return 'next_best_offer';
      return 'buy_box';
    };

    const chainDays = toNumOrNull(data.chainAfterDays);
    if (chainDays != null && (!Number.isFinite(chainDays) || chainDays < 1 || chainDays > 3650)) {
      throw new Error('Chain after days must be between 1 and 3650, or leave empty');
    }

    let followId: string | null =
      typeof data.followUpRuleSetId === 'string' && data.followUpRuleSetId.trim()
        ? data.followUpRuleSetId.trim()
        : null;
    if (followId && chainDays == null) {
      throw new Error('Set “after X days” when choosing a follow-up pricing rule');
    }
    if (chainDays != null && !followId) {
      throw new Error('Choose which pricing rule to use after those days');
    }
    if (followId) {
      const target = await (this.prisma as any).repricerRuleSet.findFirst({
        where: { id: followId, orgId },
      });
      if (!target) throw new Error('Follow-up rule must belong to your organization');
    }

    const payload: any = {
      name: (data.name ?? 'Default').slice(0, 80),
      rule1Label: toStr(data.rule1?.label).slice(0, 80) || null,
      rule1PriceReference: toPriceRef(data.rule1?.priceReference),
      rule1MinProfit: data.rule1?.minProfit ?? null,
      rule1MaxProfit: data.rule1?.maxProfit ?? null,
      rule1MinListPrice: toNumOrNull(data.rule1?.minListPrice),
      rule1MaxListPrice: toNumOrNull(data.rule1?.maxListPrice),
      rule1MinRoiPct: data.rule1?.minRoiPct ?? null,
      rule1MaxRoiPct: data.rule1?.maxRoiPct ?? null,
      rule1EndsAt: toDate(data.rule1?.endsAt ?? null),
      rule1Strategy: toStr(data.rule1?.strategy),
      rule1BeatType: toStr(data.rule1?.beatType),
      rule1BeatValue: toNumOrNull(data.rule1?.beatValue),
      rule1OnlyWhenBuyBoxFba: toBool(data.rule1?.onlyWhenBuyBoxFba, false),
      rule1IgnoreAmazon: toBool(data.rule1?.ignoreAmazon, true),
      rule1IgnoreFbm: toBool(data.rule1?.ignoreFbm, false),
      rule1IgnoreSellerViewsEnabled: toBool(data.rule1?.ignoreSellerViewsEnabled, false),
      rule1IgnoreSellerViewsBelow: data.rule1?.ignoreSellerViewsEnabled
        ? toNumOrNull(data.rule1?.ignoreSellerViewsBelow)
        : null,
      rule1IgnoreSellerIds: toIgnoreSellerIds(data.rule1?.ignoreSellerIds),
      rule1MinSellerFeedbackPct: toNumOrNull(data.rule1?.minSellerFeedbackPct),
      rule1CooldownMinutes: toNumOrNull(data.rule1?.cooldownMinutes),
      rule1SmartDelayEnabled: toBool(data.rule1?.smartDelayEnabled, true),
      rule2Label: toStr(data.rule2?.label).slice(0, 80) || null,
      rule2PriceReference: toPriceRef(data.rule2?.priceReference),
      rule2MinProfit: data.rule2?.minProfit ?? null,
      rule2MaxProfit: data.rule2?.maxProfit ?? null,
      rule2MinListPrice: toNumOrNull(data.rule2?.minListPrice),
      rule2MaxListPrice: toNumOrNull(data.rule2?.maxListPrice),
      rule2MinRoiPct: data.rule2?.minRoiPct ?? null,
      rule2MaxRoiPct: data.rule2?.maxRoiPct ?? null,
      rule2EndsAt: toDate(data.rule2?.endsAt ?? null),
      rule2Strategy: toStr(data.rule2?.strategy),
      rule2BeatType: toStr(data.rule2?.beatType),
      rule2BeatValue: toNumOrNull(data.rule2?.beatValue),
      rule2OnlyWhenBuyBoxFba: toBool(data.rule2?.onlyWhenBuyBoxFba, false),
      rule2IgnoreAmazon: toBool(data.rule2?.ignoreAmazon, true),
      rule2IgnoreFbm: toBool(data.rule2?.ignoreFbm, false),
      rule2IgnoreSellerViewsEnabled: toBool(data.rule2?.ignoreSellerViewsEnabled, false),
      rule2IgnoreSellerViewsBelow: data.rule2?.ignoreSellerViewsEnabled
        ? toNumOrNull(data.rule2?.ignoreSellerViewsBelow)
        : null,
      rule2IgnoreSellerIds: toIgnoreSellerIds(data.rule2?.ignoreSellerIds),
      rule2MinSellerFeedbackPct: toNumOrNull(data.rule2?.minSellerFeedbackPct),
      rule2CooldownMinutes: toNumOrNull(data.rule2?.cooldownMinutes),
      rule2SmartDelayEnabled: toBool(data.rule2?.smartDelayEnabled, true),
      chainAfterDays: chainDays != null ? Math.floor(chainDays) : null,
      followUpRuleSetId: followId,
    };

    const presetCount = await (this.prisma as any).repricerRuleSet.count({ where: { orgId } });
    const editingId = typeof data.id === 'string' && data.id.trim() ? data.id.trim() : null;

    let setAsActive = data.setAsActive;
    if (typeof setAsActive !== 'boolean') {
      setAsActive = presetCount === 0 ? true : false;
    }

    if (editingId) {
      const row = await (this.prisma as any).repricerRuleSet.findFirst({
        where: { id: editingId, orgId },
      });
      if (!row) throw new Error('Pricing rule not found');
      if (followId === editingId) throw new Error('A rule cannot follow itself; pick another preset');
      const updated = await (this.prisma as any).repricerRuleSet.update({
        where: { id: editingId },
        data: payload,
      });
      if (setAsActive) {
        await (this.prisma as any).repricerRuleSet.updateMany({
          where: { orgId, NOT: { id: editingId } },
          data: { isActive: false },
        });
        await (this.prisma as any).repricerRuleSet.update({
          where: { id: editingId },
          data: { isActive: true },
        });
      }
      const finalRow = await (this.prisma as any).repricerRuleSet.findUnique({
        where: { id: editingId },
      });
      return this.serializeRuleRow(finalRow);
    }

    if (followId) {
      const exists = await (this.prisma as any).repricerRuleSet.findFirst({
        where: { id: followId, orgId },
      });
      if (!exists) throw new Error('Follow-up rule must belong to your organization');
    }

    const created = await (this.prisma as any).repricerRuleSet.create({
      data: {
        orgId,
        ...payload,
        isActive: setAsActive === true,
      },
    });

    if (setAsActive === true) {
      await (this.prisma as any).repricerRuleSet.updateMany({
        where: { orgId, NOT: { id: created.id } },
        data: { isActive: false },
      });
    }

    const finalRow = await (this.prisma as any).repricerRuleSet.findUnique({
      where: { id: created.id },
    });
    return this.serializeRuleRow(finalRow);
  }

  async getRunSummary(orgId: string) {
    const selected = await (this.prisma as any).repricerSelectedSku.findMany({
      where: { orgId, enabled: true, ruleSetId: { not: null } },
      select: {
        product: {
          select: {
            id: true,
            asin: true,
            currentListedPrice: true,
            inventory: { select: { availableQty: true, totalQty: true } },
          },
        },
      },
    });
    const asinOf = new Map<string, string>();
    const productOf = new Map<
      string,
      { asin: string; price: number | null; availableQty: number }
    >();
    for (const row of selected ?? []) {
      const id = String(row.product?.id ?? '');
      if (!id) continue;
      const asin = String(row.product?.asin ?? '').trim().toUpperCase();
      asinOf.set(id, asin || id);
      const listed =
        row.product?.currentListedPrice != null ? Number(row.product.currentListedPrice) : null;
      productOf.set(id, {
        asin: asin || id,
        price: listed != null && Number.isFinite(listed) && listed > 0 ? listed : null,
        availableQty: Number(row.product?.inventory?.availableQty ?? 0),
      });
    }
    const ids = [...asinOf.keys()];
    const summary = {
      asins: new Set(asinOf.values()).size,
      buyBox: 0,
      lowestOffer: 0,
      onMinimum: 0,
      waitingForBounce: 0,
      raised: 0,
      cut: 0,
      held: 0,
      buyBoxAsins: [] as string[],
      lowestOfferAsins: [] as string[],
      onMinimumAsins: [] as string[],
      waitingForBounceAsins: [] as string[],
      waitingForBouncePrices: [] as Array<{
        productId: string;
        asin: string;
        myPrice: number;
        bestPrice: number;
      }>,
    };
    if (!ids.length) return summary;

    const logs = await this.prisma.$queryRaw<
      Array<{
        product_id: string;
        prev_price: unknown;
        next_price: unknown;
        context: unknown;
      }>
    >(Prisma.sql`
      SELECT DISTINCT ON ("product_id")
        "product_id", "prev_price", "next_price", "context"
      FROM "repricer_logs"
      WHERE "org_id" = ${orgId}
        AND "product_id" IN (${Prisma.join(ids)})
      ORDER BY "product_id", "created_at" DESC
    `);

    const num = (v: unknown): number | null => {
      const n = typeof v === 'number' ? v : Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const near = (a: number | null, b: number | null) =>
      a != null && b != null && Math.abs(a - b) <= 0.02;

    type Pos = 'buyBox' | 'lowest' | 'floor' | 'noBuyBox' | 'other';
    type Move = 'raised' | 'cut' | 'held';
    const posRank: Record<Pos, number> = { buyBox: 4, lowest: 3, floor: 2, noBuyBox: 1, other: 0 };
    const moveRank: Record<Move, number> = { raised: 2, cut: 1, held: 0 };
    const byAsin = new Map<string, { pos: Pos; move: Move }>();
    const marketByProduct = new Map<string, number>();

    for (const log of logs ?? []) {
      const asin = asinOf.get(String(log.product_id));
      if (!asin) continue;
      const ctx = (log.context ?? {}) as {
        buyBoxPrice?: unknown;
        bestOfferPrice?: unknown;
        skipNoBuyBox?: boolean;
        weOwnBuyBox?: boolean;
        bounds?: { minPrice?: unknown };
      };
      const cur = num(log.next_price) ?? num(log.prev_price);
      const prev = num(log.prev_price);
      const next = num(log.next_price);
      const minP = num(ctx.bounds?.minPrice);
      const buyBox = num(ctx.buyBoxPrice);
      const bestOffer = num(ctx.bestOfferPrice);
      const marketCandidates = [buyBox, bestOffer].filter(
        (n): n is number => n != null && n > 0,
      );
      if (marketCandidates.length) {
        marketByProduct.set(String(log.product_id), Math.min(...marketCandidates));
      }
      let pos: Pos = 'other';
      if (ctx.weOwnBuyBox === true) pos = 'buyBox';
      else if (ctx.skipNoBuyBox) {
        if (buyBox == null || buyBox <= 0) pos = 'noBuyBox';
        else if (near(cur, num(ctx.bestOfferPrice))) pos = 'lowest';
        else if (minP != null && cur != null && cur <= minP + 0.02) pos = 'floor';
      } else if (near(cur, num(ctx.bestOfferPrice))) pos = 'lowest';
      else if (minP != null && cur != null && cur <= minP + 0.02) pos = 'floor';
      let move: Move = 'held';
      if (prev != null && next != null && Math.round(next * 100) !== Math.round(prev * 100)) {
        move = next > prev ? 'raised' : 'cut';
      }
      const existing = byAsin.get(asin);
      if (!existing) byAsin.set(asin, { pos, move });
      else {
        if (posRank[pos] > posRank[existing.pos]) existing.pos = pos;
        if (moveRank[move] > moveRank[existing.move]) existing.move = move;
      }
    }

    for (const asin of new Set(asinOf.values())) {
      const stat = byAsin.get(asin) ?? { pos: 'other' as Pos, move: 'held' as Move };
      if (stat.pos === 'buyBox') {
        summary.buyBox += 1;
        summary.buyBoxAsins.push(asin);
      } else if (stat.pos === 'lowest') {
        summary.lowestOffer += 1;
        summary.lowestOfferAsins.push(asin);
      } else if (stat.pos === 'floor') {
        summary.onMinimum += 1;
        summary.onMinimumAsins.push(asin);
      }
      if (stat.move === 'raised') summary.raised += 1;
      else if (stat.move === 'cut') summary.cut += 1;
      else summary.held += 1;
    }
    const waitingAsins = new Set<string>();
    for (const [productId, product] of productOf) {
      if (!(product.availableQty > 0)) continue;
      const myPrice = product.price;
      const bestPrice = marketByProduct.get(productId) ?? null;
      if (myPrice == null || bestPrice == null) continue;
      if (myPrice <= bestPrice + 0.02) continue;
      waitingAsins.add(product.asin);
      summary.waitingForBouncePrices.push({
        productId,
        asin: product.asin,
        myPrice: Math.round(myPrice * 100) / 100,
        bestPrice: Math.round(bestPrice * 100) / 100,
      });
    }
    summary.waitingForBounceAsins = [...waitingAsins].sort();
    summary.waitingForBounce = summary.waitingForBounceAsins.length;
    summary.waitingForBouncePrices.sort((a, b) => a.asin.localeCompare(b.asin));
    summary.buyBoxAsins.sort();
    summary.lowestOfferAsins.sort();
    summary.onMinimumAsins.sort();
    return summary;
  }

  async listLogs(orgId: string, productId?: string, limit = 200) {
    const take = Math.min(500, Math.max(1, Number(limit) || 200));
    const pid = productId?.trim();
    if (pid) {
      const uuidOk =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(pid);
      if (!uuidOk) {
        throw new BadRequestException('Invalid productId (expected a UUID).');
      }
    }

    type LogRow = {
      id: string;
      productId: string;
      sku: string;
      asin?: string | null;
      imageUrl?: string | null;
      kind: string;
      message: string;
      prevPrice: unknown;
      nextPrice: unknown;
      context?: unknown;
      createdAt: Date;
      lastCheckedAt: Date | null;
    };

    let rows: LogRow[];
    try {
      rows = await this.prisma.repricerLog.findMany({
        where: { orgId, ...(pid ? { productId: pid } : {}) },
        orderBy: { createdAt: 'desc' },
        take,
        include: {
          product: { select: { asin: true, imageUrl: true } },
        },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const missingLastChecked =
        /\blast_checked_at\b/i.test(msg) || /no such column.*last_checked_at/i.test(msg);
      if (!missingLastChecked) {
        this.logger.error(`[repricer] listLogs failed: ${msg}`);
        throw e;
      }
      this.logger.warn(
        `[repricer] listLogs: last_checked_at missing on repricer_logs; raw fallback (run: npx prisma migrate deploy). ${msg.slice(0, 280)}`,
      );
      try {
        const raw = pid
          ? await this.prisma.$queryRaw<
              Array<{
                id: string;
                product_id: string;
                sku: string;
                kind: string;
                message: string;
                prev_price: unknown;
                next_price: unknown;
                created_at: Date;
                asin: string | null;
                image_url: string | null;
              }>
            >(Prisma.sql`
              SELECT l.id, l.product_id, l.sku, l.kind, l.message, l.prev_price, l.next_price, l.created_at, p.asin, p.image_url
              FROM repricer_logs l
              LEFT JOIN products p ON p.id = l.product_id
              WHERE l.org_id = ${orgId} AND l.product_id = ${pid}
              ORDER BY created_at DESC
              LIMIT ${take}
            `)
          : await this.prisma.$queryRaw<
              Array<{
                id: string;
                product_id: string;
                sku: string;
                asin: string | null;
                image_url: string | null;
                kind: string;
                message: string;
                prev_price: unknown;
                next_price: unknown;
                created_at: Date;
              }>
            >(Prisma.sql`
              SELECT l.id, l.product_id, l.sku, l.kind, l.message, l.prev_price, l.next_price, l.created_at, p.asin, p.image_url
              FROM repricer_logs l
              LEFT JOIN products p ON p.id = l.product_id
              WHERE l.org_id = ${orgId}
              ORDER BY created_at DESC
              LIMIT ${take}
            `);
        rows = raw.map((r) => ({
          id: r.id,
          productId: r.product_id,
          sku: r.sku,
          asin: (r as any).asin ?? null,
          imageUrl: (r as any).image_url ?? null,
          kind: r.kind,
          message: r.message,
          prevPrice: r.prev_price,
          nextPrice: r.next_price,
          context: null,
          createdAt: r.created_at,
          lastCheckedAt: null,
        }));
      } catch (inner) {
        this.logger.error(
          `[repricer] listLogs raw fallback failed: ${inner instanceof Error ? inner.message : String(inner)}`,
        );
        throw e;
      }
    }

    let lastEngineAt: Date | null = null;
    try {
      const org = await this.prisma.organization.findUnique({
        where: { id: orgId },
        select: { repricerLastEngineAt: true },
      });
      lastEngineAt = org?.repricerLastEngineAt ?? null;
    } catch (e) {
      this.logger.warn(
        `[repricer] listLogs: could not read repricerLastEngineAt for org ${orgId}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    return {
      logs: rows.map((r) => ({
        id: r.id,
        productId: r.productId,
        sku: r.sku,
        asin: (r as any)?.product?.asin ?? (r as any)?.asin ?? null,
        imageUrl: (r as any)?.product?.imageUrl ?? (r as any)?.imageUrl ?? null,
        kind: r.kind,
        message: r.message,
        context: (r as any)?.context ?? null,
        prevPrice: r.prevPrice != null ? Number(r.prevPrice) : null,
        nextPrice: r.nextPrice != null ? Number(r.nextPrice) : null,
        createdAt: r.createdAt,
        lastCheckedAt: r.lastCheckedAt ?? null,
      })),
      lastEngineAt,
    };
  }

  /**
   * Repricer engine:
   * - Loads selected SKUs for each org
   * - Computes a target price from rules + ROI/profit bounds
   * - When the scheduler passes dryRun=false (default), PATCHes Listings Items API to update
   *   the offer price on Amazon, then mirrors currentListedPrice in DB.
   * - When dryRun=true (set REPRICER_DRY_RUN on the worker), logs DRY-RUN. DB mirror for
   *   currentListedPrice is off unless REPRICER_SIMULATE_PRICE_UPDATE=true (opt-in).
   */
  async runEngineForAllOrgs(opts?: { dryRun?: boolean }) {
    const rows = await (this.prisma as any).repricerSelectedSku.findMany({
      where: { enabled: true },
      select: { orgId: true },
      distinct: ['orgId'],
    });
    const allowRaw = (process.env.AMAZON_SCHEDULED_SYNC_EMAILS ?? '').trim();
    let allowedOrgIds: Set<string> | null = null;
    if (allowRaw) {
      const emails = allowRaw
        .split(',')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean);
      if (emails.length) {
        const users = await this.prisma.user.findMany({
          where: {
            OR: emails.map((email) => ({
              email: { equals: email, mode: 'insensitive' as const },
            })),
          },
          select: { id: true },
        });
        const memberships = await this.prisma.organizationMembership.findMany({
          where: { userId: { in: users.map((u) => u.id) } },
          select: { orgId: true },
        });
        allowedOrgIds = new Set(memberships.map((m) => String(m.orgId)));
      }
    }
    for (const r of rows ?? []) {
      const orgId = String(r.orgId);
      if (allowedOrgIds && !allowedOrgIds.has(orgId)) continue;
      try {
        await this.runEngineForOrg(orgId, { dryRun: opts?.dryRun !== false });
      } catch {
        // non-fatal per org
      }
    }
    return { ok: true };
  }

  /**
   * Price-aware fee model for a product: fee(price) = k*price + b.
   *
   * Amazon's **referral fee is a percentage of the sale price** — it must scale when we move
   * the listing price. The stored `estimatedReferralFeePerUnit` is a frozen £ amount computed at
   * one price (`feeEstimateRawJson.PriceToEstimateFees`); using it flat understates fees when we
   * price up and overstates ROI, so the repricer would settle below the rule's true min ROI.
   *
   * FBA fulfilment is a flat fee (price-independent). Digital services fee (UK/EU ≈ 2%) is charged
   * on referral+FBA, so it scales with referral.
   *
   * Product Fees leaves are **ex-VAT**. When `feeVat.includeFeeVat` (NON_VAT orgs), scale k and b
   * so bounds match Seller Central all-in / deal-check. Finances snapshots are already all-in —
   * use `repricerFeeModelFromFinancesSnapshot` instead (do not pass feeVat there).
   *
   * Returns referralRate=null when there is no usable referral basis (caller should fall back to the
   * frozen/finances estimate via repricerAmazonFeePerUnitFromProduct).
   */
  private repricerFeeModel(
    product: {
      estimatedReferralFeePerUnit?: unknown;
      estimatedFbaFeePerUnit?: unknown;
      estimatedDigitalServiceFeePerUnit?: unknown;
      feeEstimateRawJson?: unknown;
    },
    feeVat?: { includeFeeVat: boolean; vatRatePct: number } | null,
    listedPrice?: number | null,
  ): { k: number; b: number; referralRate: number | null } {
    const toNum = (v: unknown): number | null => {
      if (v == null) return null;
      const n = typeof v === 'number' ? v : Number(String(v));
      return Number.isFinite(n) ? n : null;
    };

    // Prefer re-parsing feeEstimateRawJson for the ROI floor:
    // - referral = FinalFee (true category %)
    // - FBA = FeeAmount (pre-promo) so temporary FBA promotions are not banked on
    let ref = Math.abs(toNum(product.estimatedReferralFeePerUnit) ?? 0);
    let fba = Math.abs(toNum(product.estimatedFbaFeePerUnit) ?? 0);
    let digStored = Math.abs(toNum(product.estimatedDigitalServiceFeePerUnit) ?? 0);
    const priceAtEstimate: number | null = parseFeesEstimateListingPrice(
      product.feeEstimateRawJson,
    );
    const fromRaw = product.feeEstimateRawJson
      ? parseFeesEstimateBreakdownForRepricerFloor(product.feeEstimateRawJson)
      : null;
    if (fromRaw && (fromRaw.referralFee != null || fromRaw.fbaFee != null)) {
      if (fromRaw.referralFee != null && fromRaw.referralFee > 1e-9) {
        ref = Math.abs(fromRaw.referralFee);
      }
      if (fromRaw.fbaFee != null) {
        fba = Math.abs(fromRaw.fbaFee);
      }
      if (fromRaw.digitalServiceFee != null && fromRaw.digitalServiceFee > 1e-9) {
        digStored = Math.abs(fromRaw.digitalServiceFee);
      }
    }

    let referralRate: number | null = null;
    const listed =
      listedPrice != null && Number.isFinite(listedPrice) && listedPrice > 0 ? listedPrice : null;
    const rateBase = priceAtEstimate ?? listed;
    if (ref > 1e-9 && rateBase != null) referralRate = ref / rateBase;
    // Clamp to a sane category range; otherwise fall back to standard 15% so referral still scales.
    if (
      referralRate == null ||
      !Number.isFinite(referralRate) ||
      referralRate < 0.02 ||
      referralRate > 0.45
    ) {
      referralRate = ref > 1e-9 ? 0.15 : null;
    }

    // Digital services rate (per-product when derivable, else UK/EU 2% when fees exist).
    let digRate = 0;
    if (digStored > 1e-9 && ref + fba > 1e-9) digRate = digStored / (ref + fba);
    else if (ref + fba > 1e-9) digRate = 0.02;
    if (!Number.isFinite(digRate) || digRate < 0 || digRate > 0.1) digRate = 0.02;

    const vatMult =
      feeVat?.includeFeeVat === true
        ? 1 + (feeVat.vatRatePct ?? 20) / 100
        : 1;

    if (referralRate == null) {
      const dig =
        digStored > 1e-9
          ? digStored
          : ref + fba > 1e-9
            ? Math.round((ref + fba) * 0.02 * 100) / 100
            : 0;
      const flatEx = ref + fba + dig;
      return {
        k: 0,
        b: feeVat?.includeFeeVat
          ? amountInclVatFromEx(flatEx, feeVat.vatRatePct ?? 20)
          : flatEx,
        referralRate: null,
      };
    }

    // fee(price) = referralRate*price + fba + digRate*(referralRate*price + fba)
    // × VAT multiplier for NON_VAT so min price / ROI floors use all-in fees.
    const k = referralRate * (1 + digRate) * vatMult;
    const b = fba * (1 + digRate) * vatMult;
    return { k, b, referralRate };
  }

  /**
   * One fee quote for the ROI floor and the repricer row.
   * The product referral rate is anchored to the current list price (or the fee-estimate price).
   * At every candidate price we take the higher of that quote and the settled-fee model.
   */
  private sellerFeeQuote(
    anchorPrice: number | null,
    product: {
      estimatedReferralFeePerUnit?: unknown;
      estimatedFbaFeePerUnit?: unknown;
      estimatedDigitalServiceFeePerUnit?: unknown;
      estimatedAmazonFeePerUnit?: unknown;
      feeEstimateRawJson?: unknown;
    },
    financesSnap: {
      quantity: number;
      revenueTotal: number;
      amazonFeesTotal: number;
      settledReferralFeeTotal?: number | null;
      settledFbaFeeTotal?: number | null;
      settledDigitalServiceFeeTotal?: number | null;
      feesSource?: 'finances' | 'order_estimate';
    } | null,
    feeVat: { includeFeeVat: boolean; vatRatePct: number } | null,
  ): { at: (price: number) => number | null; model: { k: number; b: number } | null } {
    const financesFeeModel =
      financesSnap?.settledReferralFeeTotal != null
        ? this.repricerFeeModelFromFinancesSnapshot(financesSnap)
        : null;
    const productFeeModel = this.repricerFeeModel(
      {
        estimatedReferralFeePerUnit: product.estimatedReferralFeePerUnit,
        estimatedFbaFeePerUnit: product.estimatedFbaFeePerUnit,
        estimatedDigitalServiceFeePerUnit: product.estimatedDigitalServiceFeePerUnit,
        feeEstimateRawJson: product.feeEstimateRawJson,
      },
      feeVat,
      anchorPrice,
    );
    const linear = (model: { k: number; b: number } | null, price: number): number | null => {
      if (!model || !Number.isFinite(price) || price <= 0) return null;
      const n = Math.abs(model.k * price + model.b);
      return Number.isFinite(n) && n >= 0.01 ? n : null;
    };
    const at = (price: number): number | null => {
      const fromFinances =
        financesFeeModel != null && financesFeeModel.k > 1e-9
          ? linear(financesFeeModel, price)
          : financesFeeModel != null
            ? financesFeeModel.flatFeePerUnit
            : null;
      const fromProduct =
        productFeeModel.referralRate != null ? linear(productFeeModel, price) : null;
      if (fromFinances != null && fromProduct != null) return Math.max(fromFinances, fromProduct);
      if (fromProduct != null || fromFinances != null) return fromProduct ?? fromFinances;
      const fallback = this.amazonService.repricerAmazonFeePerUnitFromProduct(
        {
          currentListedPrice: price,
          estimatedReferralFeePerUnit: product.estimatedReferralFeePerUnit,
          estimatedFbaFeePerUnit: product.estimatedFbaFeePerUnit,
          estimatedDigitalServiceFeePerUnit: product.estimatedDigitalServiceFeePerUnit,
          estimatedAmazonFeePerUnit: product.estimatedAmazonFeePerUnit,
        },
        financesSnap,
        feeVat,
      );
      return fallback != null && Number.isFinite(fallback) ? Math.abs(fallback) : null;
    };
    const probe = anchorPrice != null && anchorPrice > 0 ? anchorPrice : 100;
    const finAt = financesFeeModel ? linear(financesFeeModel, probe) ?? financesFeeModel.flatFeePerUnit : null;
    const prodAt = productFeeModel.referralRate != null ? linear(productFeeModel, probe) : null;
    const model =
      prodAt != null && (finAt == null || prodAt >= finAt - 1e-9)
        ? { k: productFeeModel.k, b: productFeeModel.b }
        : financesFeeModel != null
          ? { k: financesFeeModel.k, b: financesFeeModel.b }
          : productFeeModel.referralRate != null
            ? { k: productFeeModel.k, b: productFeeModel.b }
            : null;
    return { at, model };
  }

  /**
   * Price-aware fee model from a settled Finances order line (matches Orders profit path).
   * Referral scales with sale price; FBA + digital stay flat per unit from settlement.
   */
  private repricerFeeModelFromFinancesSnapshot(snap: {
    quantity: number;
    revenueTotal: number;
    amazonFeesTotal: number;
    settledReferralFeeTotal?: number | null;
    settledFbaFeeTotal?: number | null;
    settledDigitalServiceFeeTotal?: number | null;
    feesSource?: 'finances' | 'order_estimate';
  }): {
    k: number;
    b: number;
    referralRate: number | null;
    flatFeePerUnit: number;
    source: 'finances_breakdown' | 'finances_total' | 'order_estimate';
  } | null {
    const qty = Math.max(1, Math.floor(Number(snap.quantity) || 1));
    const rev = Math.abs(Number(snap.revenueTotal));
    const feeMag = Math.abs(Number(snap.amazonFeesTotal));
    const flatFeePerUnit = feeMag / qty;
    if (!Number.isFinite(flatFeePerUnit) || flatFeePerUnit < 0.01) return null;

    const refMag =
      snap.settledReferralFeeTotal != null
        ? Math.abs(Number(snap.settledReferralFeeTotal)) / qty
        : 0;
    const fbaMag =
      snap.settledFbaFeeTotal != null ? Math.abs(Number(snap.settledFbaFeeTotal)) / qty : 0;
    const digMag =
      snap.settledDigitalServiceFeeTotal != null
        ? Math.abs(Number(snap.settledDigitalServiceFeeTotal)) / qty
        : 0;

    const breakdownSource =
      snap.feesSource === 'order_estimate' ? 'order_estimate' : 'finances_breakdown';

    if (refMag > 1e-9 && rev > 1e-9) {
      const referralRate = refMag / rev;
      if (Number.isFinite(referralRate) && referralRate > 0 && referralRate < 0.95) {
        return {
          k: referralRate,
          b: fbaMag + digMag,
          referralRate,
          flatFeePerUnit,
          source: breakdownSource,
        };
      }
    }

    return {
      k: 0,
      b: flatFeePerUnit,
      referralRate: null,
      flatFeePerUnit,
      source: snap.feesSource === 'order_estimate' ? 'order_estimate' : 'finances_total',
    };
  }

  private computeBounds(params: {
    cost: number | null;
    fee: number | null;
    minProfit: number | null;
    maxProfit: number | null;
    minRoiPct: number | null;
    maxRoiPct: number | null;
    /** Optional listing-currency floor (combined with profit/ROI: strictest min wins). */
    minListPrice?: number | null;
    /** Optional listing-currency ceiling (combined with profit/ROI: strictest max wins). */
    maxListPrice?: number | null;
    /** Optional price-aware fee model fee(price)=k*price+b. When set, referral scales with price. */
    feeModel?: { k: number; b: number } | null;
  }) {
    const { cost, fee, minProfit, maxProfit, minRoiPct, maxRoiPct, minListPrice, maxListPrice, feeModel } = params;
    if (cost == null || !Number.isFinite(cost) || cost <= 0) return null;
    // Fees can be stored as negative (common in orders/finances). Bounds should use absolute fee cost.
    const f = fee != null && Number.isFinite(fee) ? Math.abs(fee) : 0;
    const minProfitAbs = minProfit != null && Number.isFinite(minProfit) ? minProfit : null;
    const maxProfitAbs = maxProfit != null && Number.isFinite(maxProfit) ? maxProfit : null;
    const minRoi = minRoiPct != null && Number.isFinite(minRoiPct) ? minRoiPct / 100 : null;
    const maxRoi = maxRoiPct != null && Number.isFinite(maxRoiPct) ? maxRoiPct / 100 : null;

    // With a price-aware fee model, solve  price - (k*price + b) - cost >= target  for price:
    //   price >= (cost*(1+roi) + b) / (1 - k)   (ROI)   /   (cost + profit + b)/(1-k)  (profit)
    const useModel =
      feeModel != null && Number.isFinite(feeModel.k) && feeModel.k >= 0 && feeModel.k < 0.95;
    const solveMin = (rhsBase: number): number =>
      useModel ? (rhsBase + feeModel!.b) / (1 - feeModel!.k) : rhsBase + f;

    const minByProfit = minProfitAbs != null ? solveMin(cost + minProfitAbs) : null;
    const minByRoi = minRoi != null ? solveMin(cost * (1 + minRoi)) : null;
    const maxByProfit = maxProfitAbs != null ? solveMin(cost + maxProfitAbs) : null;
    const maxByRoi = maxRoi != null ? solveMin(cost * (1 + maxRoi)) : null;

    const minCandidates = [minByProfit, minByRoi].filter((n) => n != null) as number[];
    const maxCandidates = [maxByProfit, maxByRoi].filter((n) => n != null) as number[];
    let minPrice = minCandidates.length ? Math.max(...minCandidates) : null;
    let maxPrice = maxCandidates.length ? Math.min(...maxCandidates) : null;

    const listFloor =
      minListPrice != null && Number.isFinite(minListPrice) && minListPrice > 0 ? minListPrice : null;
    const listCeil =
      maxListPrice != null && Number.isFinite(maxListPrice) && maxListPrice > 0 ? maxListPrice : null;
    if (listFloor != null) {
      minPrice = minPrice != null ? Math.max(minPrice, listFloor) : listFloor;
    }
    if (listCeil != null) {
      maxPrice = maxPrice != null ? Math.min(maxPrice, listCeil) : listCeil;
    }
    if (minPrice != null && maxPrice != null && maxPrice < minPrice) {
      return null;
    }

    return { minPrice, maxPrice, fee: f, cost };
  }

  private static readonly ANCHORED_UNCHANGED_LEGACY_MSG =
    'No change: current price already satisfies rules/bounds.';
  private static readonly ANCHORED_UNCHANGED_CURRENT_MSG = 'Leaving price unchanged.';
  private static readonly SKIP_NO_BUY_BOX_UNCHANGED_MSG =
    'Skipped: no buy box on listing; leaving price unchanged.';

  /** Log lines that should collapse to one anchored row per product (not real price moves). */
  private static isIdleChurnLogMessage(message: string): boolean {
    return (
      message === RepricerService.SKIP_NO_BUY_BOX_UNCHANGED_MSG ||
      message === RepricerService.ANCHORED_UNCHANGED_LEGACY_MSG ||
      message === RepricerService.ANCHORED_UNCHANGED_CURRENT_MSG ||
      message.startsWith('No change:')
    );
  }

  /**
   * Finds the anchored "unchanged" row for upsert (one row per product; lastCheckedAt bumped each tick).
   * Must query by JSON/message — not "last 100 rows": busy SKUs exceed that and we would insert a new
   * "no change" line every run instead of updating the anchor.
   */
  private async findAnchoredUnchangedLogRow(orgId: string, productId: string) {
    const prisma = this.prisma as any;
    try {
      // Do NOT select lastCheckedAt here: older DBs may not have repricer_logs.last_checked_at yet.
      const byFlag = await prisma.repricerLog.findFirst({
        where: {
          orgId,
          productId,
          context: { path: ['unchangedAnchor'], equals: true },
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true, kind: true, message: true, context: true, createdAt: true },
      });
      if (byFlag) return byFlag;

      return await prisma.repricerLog.findFirst({
        where: {
          orgId,
          productId,
          kind: 'decision',
          message: {
            in: [
              RepricerService.ANCHORED_UNCHANGED_LEGACY_MSG,
              RepricerService.ANCHORED_UNCHANGED_CURRENT_MSG,
              RepricerService.SKIP_NO_BUY_BOX_UNCHANGED_MSG,
            ],
          },
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true, kind: true, message: true, context: true, createdAt: true },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const missingLastChecked =
        /\blast_checked_at\b/i.test(msg) || /no such column.*last_checked_at/i.test(msg);
      if (missingLastChecked) {
        // Anchored unchanged rows are optional; skip the optimization until migrations are applied.
        return null;
      }
      throw e;
    }
  }

  /**
   * Removes only the single "unchanged listing" anchor row for a product (if any).
   * Do not use Prisma `deleteMany` JSON path filters: some drivers omit the JSON predicate and
   * delete every `repricer_logs` row for that org+product — wiping full history on each run.
   */
  private async deleteAnchoredUnchangedLogsForProduct(orgId: string, productId: string) {
    const rows = await (this.prisma as any).repricerLog.findMany({
      where: { orgId, productId },
      select: { id: true, context: true },
    });
    const ids = (rows ?? [])
      .filter((r: { context: unknown }) => {
        const c = r.context as Record<string, unknown> | null;
        return c != null && typeof c === 'object' && c['unchangedAnchor'] === true;
      })
      .map((r: { id: string }) => r.id);
    if (ids.length > 0) {
      await (this.prisma as any).repricerLog.deleteMany({ where: { id: { in: ids } } });
    }
  }

  /**
   * Removes older idle-churn rows for this product (everything except keepId that matches idle patterns).
   * Uses findMany + in-JS match so we never depend on Prisma deleteMany + OR/startsWith quirks.
   */
  private async deleteStaleUnchangedRepricerLogsExcept(orgId: string, productId: string, keepId: string) {
    const candidates = await this.prisma.repricerLog.findMany({
      where: { orgId, productId, id: { not: keepId } },
      select: { id: true, message: true, context: true, kind: true },
      take: 10_000,
    });
    const killIds = candidates
      .filter((r) => {
        if (r.kind !== 'decision') return false;
        if (RepricerService.isIdleChurnLogMessage(r.message)) return true;
        const c = r.context as Record<string, unknown> | null;
        return c != null && typeof c === 'object' && c['unchangedAnchor'] === true;
      })
      .map((r) => r.id);
    if (killIds.length > 0) {
      await this.prisma.repricerLog.deleteMany({ where: { id: { in: killIds } } });
    }
  }

  /**
   * After a repricer log, the "expected" listing price is last nextPrice if set, else last prevPrice
   * (unchanged / skip rows store null next in DB). If currentListedPrice in the app differs, something
   * else changed the price (Amazon sync, manual edit, etc.) — log it so the table isn't missing a step.
   */
  private async inferListedPriceFromLastRepricerLog(orgId: string, productId: string): Promise<number | null> {
    const last = await (this.prisma as any).repricerLog.findFirst({
      where: { orgId, productId },
      orderBy: { createdAt: 'desc' },
      select: { prevPrice: true, nextPrice: true },
    });
    if (!last) return null;
    const n = last.nextPrice != null ? Number(last.nextPrice) : null;
    const pv = last.prevPrice != null ? Number(last.prevPrice) : null;
    if (n != null && Number.isFinite(n)) return n;
    if (pv != null && Number.isFinite(pv)) return pv;
    return null;
  }

  private async maybeLogExternalListingPriceDrift(
    orgId: string,
    productId: string,
    sku: string,
    current: number,
  ) {
    const implied = await this.inferListedPriceFromLastRepricerLog(orgId, productId);
    if (implied == null || !Number.isFinite(implied)) return;
    if (Math.round(implied * 100) === Math.round(current * 100)) return;
    await (this.prisma as any).repricerLog.create({
      data: {
        orgId,
        productId,
        sku,
        kind: 'decision',
        message: `Listing price in app is ${current.toFixed(2)}; last repricer log implied ${implied.toFixed(2)} (change happened outside this repricer — e.g. Amazon sync, manual edit, or another tool).`,
        prevPrice: implied as any,
        nextPrice: current as any,
        context: { externalPriceDrift: true } as any,
      },
    });
  }

  private defaultMarketplaceIdForRegion(region: string | null | undefined): string {
    switch ((region ?? '').toLowerCase()) {
      case 'na':
        return 'ATVPDKIKX0DER';
      case 'fe':
        return 'A1VC38T7YXB528';
      case 'eu':
      default:
        return 'A1F83G8C2ARO7P'; // UK (EU region default)
    }
  }

  /** Buy Box price + lowest and second-lowest competitive offers (from CompetitivePrices), when available. */
  private parseCompetitivePricingTargets(res: any): { buyBox: number | null; bestOffer: number | null; nextBestOffer: number | null } {
    const root = res?.payload ?? res;
    const payload = root?.payload ?? root;
    const list = Array.isArray(payload) ? payload : Array.isArray(root) ? root : [];
    const extractAmount = (p: any): number | null => {
      if (p == null) return null;
      const amount =
        p.Amount ??
        p.amount ??
        p.value ??
        p.Value ??
        p?.ListingPrice?.Amount ??
        p?.ListingPrice?.amount;
      if (typeof amount === 'number' && Number.isFinite(amount)) return amount;
      if (typeof amount === 'string') {
        const n = parseFloat(amount);
        return Number.isFinite(n) ? n : null;
      }
      return null;
    };

    let buyBox: number | null = null;
    const competitiveAmounts: number[] = [];

    for (const it of list) {
      if (it?.status && String(it.status).toLowerCase() !== 'success') {
        continue;
      }
      // SP-API v0 returns Product.CompetitivePricing (not CompetitivePricing on the row root).
      const cp =
        it?.Product?.CompetitivePricing ??
        it?.product?.competitivePricing ??
        it?.CompetitivePricing ??
        it?.competitivePricing ??
        it;
      const buyBoxArr = cp?.BuyBoxPrices ?? cp?.buyBoxPrices ?? [];
      if (Array.isArray(buyBoxArr)) {
        for (const bb of buyBoxArr) {
          const lp = bb?.ListingPrice ?? bb?.listingPrice ?? bb?.Price ?? bb?.price;
          const amt = extractAmount(lp);
          if (amt != null && amt > 0) {
            buyBox = amt;
            break;
          }
        }
      }
      const compArr = cp?.CompetitivePrices ?? cp?.competitivePrices ?? [];
      if (Array.isArray(compArr)) {
        for (const c of compArr) {
          const price = c?.Price ?? c?.price;
          const belongs =
            c?.belongsToRequester === true ||
            c?.BelongsToRequester === true ||
            price?.belongsToRequester === true ||
            price?.BelongsToRequester === true;
          if (belongs) continue;
          const lp = price?.ListingPrice ?? price?.listingPrice;
          const amt = extractAmount(lp);
          if (amt != null && amt > 0) competitiveAmounts.push(amt);
          const ld = price?.LandedPrice ?? price?.landedPrice;
          const amt2 = extractAmount(ld);
          if (amt2 != null && amt2 > 0) competitiveAmounts.push(amt2);
        }
      }
    }

    const unique = Array.from(
      new Set(competitiveAmounts.filter((n) => Number.isFinite(n) && n > 0)),
    ).sort((a, b) => a - b);
    let bestOffer: number | null = unique.length ? unique[0] : null;
    let nextBestOffer: number | null = unique.length > 1 ? unique[1] : null;
    if (bestOffer == null) bestOffer = buyBox;
    if (nextBestOffer == null) {
      // Fallback: if buy box is above the lowest competitive offer, treat it as the "next" anchor.
      nextBestOffer =
        buyBox != null && buyBox > (bestOffer ?? 0) ? buyBox : null;
    }

    return { buyBox, bestOffer, nextBestOffer };
  }

  private parseBuyBoxPriceFromCompetitivePricing(res: any): number | null {
    return this.parseCompetitivePricingTargets(res).buyBox;
  }

  /**
   * Known Amazon retail seller IDs per marketplace (for the "Ignore Amazon" rule).
   * GetItemOffers does not flag Amazon's own offer, so we match on seller id.
   * Override / extend via REPRICER_AMAZON_SELLER_IDS (comma-separated) without a deploy.
   */
  private amazonRetailSellerIds(marketplaceId: string): Set<string> {
    const known: Record<string, string[]> = {
      A1F83G8C2ARO7P: ['A3P5ROKL5A1OLE'], // UK
      ATVPDKIKX0DER: ['ATVPDKIKX0DER'], // US
      A1PA6795UKMFR9: ['A3JWKAKR8XB7XF'], // DE
      A13V1IB3VIYZZH: ['A1X6FK5RDHNB96'], // FR
      APJ6JRA9NG5V4: ['A11IL2PNWYJU7H'], // IT
      A1RKKUPIHCS9HS: ['A1AT7YVPFBWXBL'], // ES
    };
    const set = new Set<string>((known[marketplaceId] ?? []).map((s) => s.trim()).filter(Boolean));
    const extra = (process.env.REPRICER_AMAZON_SELLER_IDS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const id of extra) set.add(id);
    return set;
  }

  /**
   * Parse GetItemOffers into repricing anchors, applying seller-level filters.
   *
   * Filters drop competing offers we should not chase (our own offer, FBM sellers, Amazon,
   * blocked seller ids, low feedback %, sellers with too few ratings). The buy-box anchor is
   * only used when the buy-box winner survives the filters.
   */
  private parseItemOffersTargets(
    res: any,
    opts: {
      sellerId?: string | null;
      ignoreFbm?: boolean;
      ignoreAmazon?: boolean;
      amazonSellerIds?: Set<string>;
      ignoreSellerIds?: Set<string>;
      minSellerFeedbackPct?: number | null;
      minSellerRatingCount?: number | null;
    },
  ): {
    buyBox: number | null;
    bestOffer: number | null;
    nextBestOffer: number | null;
    buyBoxIsFba: boolean | null;
    weOwnBuyBox: boolean;
    hadOffers: boolean;
    keptCount: number;
    keptPrices: number[];
  } {
    const root = res?.payload ?? res;
    const payload = root?.payload ?? root;
    const offers: any[] = Array.isArray(payload?.Offers)
      ? payload.Offers
      : Array.isArray(payload?.offers)
        ? payload.offers
        : [];

    const num = (v: unknown): number | null => {
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (typeof v === 'string') {
        const n = parseFloat(v);
        return Number.isFinite(n) ? n : null;
      }
      return null;
    };
    const landed = (o: any): number | null => {
      const listing = num(o?.ListingPrice?.Amount ?? o?.listingPrice?.amount);
      if (listing == null) return null;
      const ship = num(o?.Shipping?.Amount ?? o?.shipping?.amount) ?? 0;
      const total = listing + ship;
      return Number.isFinite(total) && total > 0 ? total : null;
    };
    const isFba = (o: any): boolean =>
      Boolean(o?.IsFulfilledByAmazon ?? o?.isFulfilledByAmazon);
    const isBuyBoxWinner = (o: any): boolean =>
      Boolean(o?.IsBuyBoxWinner ?? o?.isBuyBoxWinner);
    const sellerOf = (o: any): string => String(o?.SellerId ?? o?.sellerId ?? '').trim();

    const ownId = String(opts.sellerId ?? '').trim();
    const amazonIds = opts.amazonSellerIds ?? new Set<string>();
    const blocked = opts.ignoreSellerIds ?? new Set<string>();
    const minFb = opts.minSellerFeedbackPct ?? null;
    const minCount = opts.minSellerRatingCount ?? null;

    // Fulfillment of the *actual* current buy box winner (before filtering) — for onlyWhenBuyBoxFba.
    let buyBoxIsFba: boolean | null = null;
    let weOwnBuyBox = false;
    for (const o of offers) {
      if (!isBuyBoxWinner(o)) continue;
      if (buyBoxIsFba == null) buyBoxIsFba = isFba(o);
      if (ownId && sellerOf(o) === ownId) weOwnBuyBox = true;
    }

    const kept: { price: number; isBuyBoxWinner: boolean }[] = [];
    for (const o of offers) {
      const seller = sellerOf(o);
      if (ownId && seller && seller === ownId) continue; // our own offer
      if (opts.ignoreFbm && !isFba(o)) continue;
      if (opts.ignoreAmazon && seller && amazonIds.has(seller)) continue;
      if (blocked.size > 0 && seller && blocked.has(seller)) continue;
      if (minFb != null) {
        const pct = num(
          o?.SellerFeedbackRating?.SellerPositiveFeedbackRating ??
            o?.sellerFeedbackRating?.sellerPositiveFeedbackRating,
        );
        if (pct == null || pct < minFb) continue; // unknown/low feedback excluded
      }
      if (minCount != null) {
        const cnt = num(
          o?.SellerFeedbackRating?.FeedbackCount ?? o?.sellerFeedbackRating?.feedbackCount,
        );
        if (cnt == null || cnt < minCount) continue;
      }
      const price = landed(o);
      if (price == null) continue;
      kept.push({ price, isBuyBoxWinner: isBuyBoxWinner(o) });
    }

    const prices = kept.map((k) => k.price).sort((a, b) => a - b);
    const uniqueAsc = Array.from(new Set(prices));
    const bestOffer = uniqueAsc.length ? uniqueAsc[0] : null;
    const nextBestOffer = uniqueAsc.length > 1 ? uniqueAsc[1] : null;
    const winner = kept.find((k) => k.isBuyBoxWinner);
    const buyBox = winner ? winner.price : null;

    return {
      buyBox,
      bestOffer,
      nextBestOffer,
      buyBoxIsFba,
      weOwnBuyBox,
      hadOffers: offers.length > 0,
      keptCount: kept.length,
      keptPrices: kept.map((k) => k.price),
    };
  }

  private marketplaceIdToCurrency(marketplaceId: string): string {
    return marketplaceIdToListingCurrency(marketplaceId);
  }

  private parseListingPatchMeta(
    res: unknown,
    fallbackMarketplaceId: string,
    fallbackProductType?: string | null,
  ): { marketplaceId: string; productType: string; currency: string } | null {
    return parseListingPatchMetaFromGetListingsItem(res, fallbackMarketplaceId, fallbackProductType);
  }

  private listingsGetRetryableError(e: unknown): boolean {
    return isListingsGetRetryableError(e);
  }

  private async resolveListingPatchMeta(
    creds: SpApiCredentials,
    sellerId: string,
    sku: string,
    fallbackProductType?: string | null,
  ): Promise<{ marketplaceId: string; productType: string; currency: string } | null> {
    const skuNorm = String(sku ?? '').trim();
    if (!skuNorm) return null;
    const defaultMid = this.defaultMarketplaceIdForRegion(creds.region);
    const regionMids = this.spApiClient.marketplaceIdsForListingPriceRefresh(creds.region);
    const marketplaceIds = [
      defaultMid,
      ...regionMids.filter((id) => id !== defaultMid),
    ];
    let lastErr: string | null = null;
    for (const mid of marketplaceIds) {
      try {
        const res = await this.spApiClient.getListingsItem(creds, sellerId, skuNorm, [mid], [
          'summaries',
          'offers',
          'attributes',
        ]);
        const meta = this.parseListingPatchMeta(res, mid, fallbackProductType);
        if (meta) return meta;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        lastErr = msg;
        if (this.listingsGetRetryableError(e)) continue;
        this.logger.warn(
          `[resolveListingPatchMeta] getListingsItem SKU=${skuNorm} marketplace=${mid}: ${msg}`,
        );
      }
    }
    if (typeof fallbackProductType === 'string' && fallbackProductType.trim()) {
      return {
        marketplaceId: defaultMid,
        productType: fallbackProductType.trim(),
        currency: this.marketplaceIdToCurrency(defaultMid),
      };
    }
    if (lastErr) {
      this.logger.warn(
        `[resolveListingPatchMeta] SKU=${skuNorm} failed all marketplaces; last error: ${lastErr}`,
      );
    }
    return null;
  }

  private async patchAmazonListingPrice(
    creds: SpApiCredentials,
    sellerId: string,
    sku: string,
    nextPrice: number,
    fallbackProductType?: string | null,
    opts?: { orgId?: string; asin?: string | null },
  ): Promise<unknown> {
    let meta = await this.resolveListingPatchMeta(creds, sellerId, sku, fallbackProductType);
    if (!meta && opts?.orgId && opts?.asin?.trim()) {
      const cat = await this.amazonService.fetchAndStoreCatalogCategoryForAsin(
        opts.orgId,
        '',
        opts.asin.trim(),
      );
      if (cat.productType?.trim()) {
        const mid = this.defaultMarketplaceIdForRegion(creds.region);
        meta = {
          marketplaceId: mid,
          productType: cat.productType.trim(),
          currency: this.marketplaceIdToCurrency(mid),
        };
      }
    }
    if (!meta) {
      throw new Error(
        'Could not resolve listing metadata for price update (Listings GET failed and no product type on file for this SKU).',
      );
    }
    const skuNorm = String(sku ?? '').trim();
    const body = {
      productType: meta.productType,
      patches: [
        {
          op: 'replace',
          path: '/attributes/purchasable_offer',
          value: [
            {
              marketplace_id: meta.marketplaceId,
              currency: meta.currency,
              our_price: [
                {
                  schedule: [{ value_with_tax: nextPrice }],
                },
              ],
            },
          ],
        },
      ],
    };
    const res = await this.spApiClient.patchListingsItem(
      creds,
      sellerId,
      skuNorm,
      meta.marketplaceId,
      body,
    );
    this.throwIfListingsPatchRejected(res, skuNorm);
    const issues = (res as any)?.issues ?? (res as any)?.Issues;
    if (Array.isArray(issues) && issues.length > 0) {
      this.logger.warn(
        `[repricer] patchListingsItem non-fatal issues for SKU ${sku}: ${JSON.stringify(issues).slice(0, 1200)}`,
      );
    }
    return res;
  }

  /**
   * Amazon often returns HTTP 200 with an `issues` array; ERROR-level issues mean the update may not apply.
   * Do not mirror the new price into our DB when this happens, or Seller Central and our app will disagree.
   */
  private throwIfListingsPatchRejected(res: unknown, sku: string) {
    const issues = (res as any)?.issues ?? (res as any)?.Issues;
    if (!Array.isArray(issues) || issues.length === 0) return;
    const fatal: string[] = [];
    for (const i of issues) {
      if (!i || typeof i !== 'object') continue;
      const sev = String((i as any).severity ?? (i as any).Severity ?? '').toUpperCase();
      if (['ERROR', 'FATAL', 'CRITICAL'].includes(sev)) {
        fatal.push(String((i as any).message ?? (i as any).Message ?? (i as any).code ?? JSON.stringify(i)));
      }
    }
    if (fatal.length) {
      throw new Error(
        `Amazon Listings PATCH issues for SKU ${sku} (price likely unchanged on Amazon until resolved): ${fatal.join(' | ')}`,
      );
    }
  }

  private async readSmartSnapshot(orgId: string, product: any, marketplaceId: string) {
    const productId = String(product?.id ?? '');
    if (!productId) return null;
    const existing = await (this.prisma as any).repricerMarketSnapshot.findFirst({
      where: { orgId, productId },
    });
    const age = existing?.refreshedAt ? Date.now() - new Date(existing.refreshedAt).getTime() : Infinity;
    if (existing && age < 20 * 60 * 60 * 1000) return existing;
    const asin = String(product?.asin ?? '').trim();
    if (!asin || !this.keepa.isConfigured()) return existing ?? null;
    try {
      const domainId = marketplaceIdToKeepaDomain(marketplaceId);
      const res = await this.keepa.fetchProduct({ asin, domainId, days: 90, statsDays: 90 });
      const item = (res.products ?? [])[0];
      if (!item) return existing ?? null;
      const summary = summarizeKeepaProduct(item, domainId);
      const data = {
        estMonthlySales: summary.monthlySold,
        keepaAvg90Price: summary.buyBox.avg90 ?? summary.new.avg90,
        buyBoxPrice: summary.buyBox.current,
        fbaOfferCount: summary.offerCount,
        ourStock:
          Number(product?.inventory?.totalQty ?? 0) + Number(product?.inventory?.inboundQty ?? 0),
        refreshedAt: new Date(),
      };
      this.logger.log(
        `Smart snapshot ${asin} tokensLeft=${res.tokensLeft ?? '?'} tokensUsed=${res.tokensConsumed ?? '?'}`,
      );
      return (this.prisma as any).repricerMarketSnapshot.upsert({
        where: { orgId_productId: { orgId, productId } },
        create: { orgId, productId, ...data },
        update: data,
      });
    } catch (e) {
      this.logger.warn(
        `Smart snapshot skipped for ${asin}: ${e instanceof Error ? e.message : String(e)}`,
      );
      return existing ?? null;
    }
  }

  async setSmartRepricing(orgId: string, productId: string, enabled: boolean) {
    const pid = productId.trim();
    if (!pid) throw new BadRequestException('productId is required');
    const userIds = await this.getOrgMemberUserIds(orgId);
    const product = await this.prisma.product.findFirst({
      where: { id: pid, userId: { in: userIds } },
      select: { id: true, asin: true },
    });
    if (!product) throw new BadRequestException('SKU is not available for your organization');
    let smart = await (this.prisma as any).repricerRuleSet.findFirst({
      where: { orgId, name: 'Smart Repricing' },
    });
    if (!smart) {
      smart = await (this.prisma as any).repricerRuleSet.create({
        data: {
          orgId,
          name: 'Smart Repricing',
          isActive: false,
          rule1Strategy: 'smart_repricing',
          rule1MinRoiPct: 15,
          rule1PriceReference: 'buy_box',
          minProfitBuffer: 2,
          smartStepUpPct: 3,
          smartMaxDropPct: 3,
          smartQ4Multiplier: 1.5,
        },
      });
    }
    const row = await (this.prisma as any).repricerSelectedSku.findUnique({
      where: { orgId_productId: { orgId, productId: pid } },
    });
    const next = toggleSmartRule({
      enabled,
      currentRuleId: row?.ruleSetId ?? null,
      previousRuleId: row?.previousRuleSetId ?? null,
      smartRuleId: String(smart.id),
    });
    await (this.prisma as any).repricerSelectedSku.upsert({
      where: { orgId_productId: { orgId, productId: pid } },
      create: {
        orgId,
        productId: pid,
        ruleSetId: next.ruleSetId,
        previousRuleSetId: next.previousRuleId,
        enabled: true,
      },
      update: {
        ruleSetId: next.ruleSetId,
        previousRuleSetId: next.previousRuleId,
        enabled: true,
      },
    });
    if (next.ruleSetId) await this.clearAutoEnrollOptOut(orgId, [pid]);
    else await this.markAutoEnrollOptOut(orgId, [pid], 'rule_removed');
    return { ok: true as const, selected: await this.getSelectedSkus(orgId) };
  }

  /** Cached Keepa 90-day buy box average. Refreshed at most daily, and only when a step is due. */
  private async keepaAvg90ForWalkUp(opts: {
    product: any;
    marketplaceId: string;
    due: boolean;
  }): Promise<number | null> {
    const cached =
      opts.product?.keepaBuyBoxAvg90 != null && Number.isFinite(Number(opts.product.keepaBuyBoxAvg90))
        ? Number(opts.product.keepaBuyBoxAvg90)
        : null;
    const at = opts.product?.keepaBuyBoxAvg90At ? new Date(opts.product.keepaBuyBoxAvg90At) : null;
    const fresh = at != null && Date.now() - at.getTime() < 24 * 60 * 60 * 1000;
    if (cached != null && fresh) return cached;
    if (!opts.due) return cached;
    const asin = String(opts.product?.asin ?? '').trim();
    if (!asin || !this.keepa.isConfigured()) return cached;
    try {
      const domainId = marketplaceIdToKeepaDomain(opts.marketplaceId);
      const res = await this.keepa.fetchProduct({ asin, domainId, days: 90, statsDays: 90 });
      const product = (res.products ?? [])[0];
      if (!product) return cached;
      const summary = summarizeKeepaProduct(product, domainId);
      const avg = summary.buyBox.avg90 ?? summary.new.avg90;
      await this.prisma.product.update({
        where: { id: opts.product.id },
        data: {
          keepaBuyBoxAvg90: avg as any,
          keepaBuyBoxAvg90At: new Date(),
        } as any,
      });
      return avg ?? cached;
    } catch (e) {
      this.logger.warn(
        `Keepa 90-day average skipped for ${asin}: ${e instanceof Error ? e.message : String(e)}`,
      );
      return cached;
    }
  }

  async runEngineForOrg(orgId: string, opts?: { dryRun?: boolean }) {
    const maxPerTickRaw = Number(process.env.REPRICER_MAX_SKUS_PER_TICK ?? 0);
    const maxPerTick =
      Number.isFinite(maxPerTickRaw) && maxPerTickRaw > 0
        ? Math.max(1, Math.min(50_000, Math.floor(maxPerTickRaw)))
        : 50_000;
    const selected = await (this.prisma as any).repricerSelectedSku.findMany({
      where: {
        orgId,
        enabled: true,
        OR: [
          { ruleSetId: { not: null } },
          { minListPrice: { not: null } },
          { maxListPrice: { not: null } },
        ],
      },
      include: {
        product: {
          select: {
            id: true,
            sku: true,
            asin: true,
            productType: true,
            costOfGoods: true,
            estimatedAmazonFeePerUnit: true,
            estimatedReferralFeePerUnit: true,
            estimatedFbaFeePerUnit: true,
            estimatedDigitalServiceFeePerUnit: true,
            currentListedPrice: true,
            hypotheticalListPriceUpdatedAt: true,
            keepaBuyBoxAvg90: true,
            keepaBuyBoxAvg90At: true,
            feeEstimateRawJson: true,
            inventory: { select: { totalQty: true, availableQty: true } },
          },
        },
        ruleSet: true,
      },
      orderBy: { createdAt: 'asc' },
      take: maxPerTick,
    });

    const activeFallbackEarly = await (this.prisma as any).repricerRuleSet.findFirst({
      where: { orgId, isActive: true },
      orderBy: { updatedAt: 'desc' },
    });

    const hypoEveryMs = (() => {
      const raw = Number(process.env.REPRICER_HYPOTHETICAL_EVERY_MS);
      return Number.isFinite(raw) && raw > 0 ? raw : 3 * 60 * 60 * 1000;
    })();
    const hypoCutoff = new Date(Date.now() - hypoEveryMs);
    const selectedIds = (selected ?? [])
      .map((r: any) => String(r.product?.id ?? r.productId ?? ''))
      .filter((id: string) => id.length > 0);
    if (activeFallbackEarly) {
      const userIds = await this.getOrgMemberUserIds(orgId);
      if (userIds.length) {
        const extras = await this.prisma.product.findMany({
          where: {
            userId: { in: userIds },
            asin: { not: null },
            sku: { not: '' },
            currentListedPrice: { not: null },
            costOfGoods: { not: null },
            ...(selectedIds.length ? { id: { notIn: selectedIds } } : {}),
            AND: [
              {
                OR: [
                  { inventory: { is: null } },
                  { inventory: { is: { totalQty: { lte: 0 }, availableQty: { lte: 0 } } } },
                ],
              },
              {
                OR: [
                  { hypotheticalListPriceUpdatedAt: null },
                  { hypotheticalListPriceUpdatedAt: { lt: hypoCutoff } },
                ],
              },
            ],
          },
          select: {
            id: true,
            sku: true,
            asin: true,
            productType: true,
            costOfGoods: true,
            estimatedAmazonFeePerUnit: true,
            estimatedReferralFeePerUnit: true,
            estimatedFbaFeePerUnit: true,
            estimatedDigitalServiceFeePerUnit: true,
            currentListedPrice: true,
            hypotheticalListPriceUpdatedAt: true,
            keepaBuyBoxAvg90: true,
            keepaBuyBoxAvg90At: true,
            feeEstimateRawJson: true,
            inventory: { select: { totalQty: true, availableQty: true } },
          },
          take: 40,
          orderBy: { hypotheticalListPriceUpdatedAt: { sort: 'asc', nulls: 'first' } },
        });
        for (const product of extras) {
          selected.push({
            productId: product.id,
            product,
            ruleSet: activeFallbackEarly,
            shadowOnly: true,
          });
        }
      }
    }

    if (!selected?.length) {
      await this.touchRepricerEngineAt(orgId);
      return { ok: true, orgId, processed: 0 };
    }

    const userIdsForFees = await this.getOrgMemberUserIds(orgId);
    const engineProductIds = selected
      .map((r: any) => String(r.product?.id ?? ''))
      .filter((id: string) => id.length > 0);
    const financesSnapEngine =
      engineProductIds.length > 0
        ? await this.amazonService.getLatestFinancesFeeSnapshotsForProducts(
            userIdsForFees,
            engineProductIds,
          )
        : new Map<
            string,
            {
              quantity: number;
              revenueTotal: number;
              amazonFeesTotal: number;
              settledReferralFeeTotal: number | null;
              settledFbaFeeTotal: number | null;
              settledDigitalServiceFeeTotal: number | null;
              feesSource: 'finances' | 'order_estimate';
            }
          >();
    const feeVat = await this.amazonService.resolveOrgAmazonFeeVatPolicy(orgId);

    const activeFallback = await (this.prisma as any).repricerRuleSet.findFirst({
      where: { orgId, isActive: true },
      orderBy: { updatedAt: 'desc' },
    });

    let creds: SpApiCredentials | null = null;
    let marketplaceId = 'A1F83G8C2ARO7P';
    let sellerId: string | null = null;
    try {
      const ctx = await this.amazonService.getOrgAmazonSpApiListingContext(orgId);
      creds = ctx.credentials;
      marketplaceId = this.defaultMarketplaceIdForRegion(creds.region);
      sellerId = ctx.sellerId;
    } catch {
      creds = null;
    }

    // Last actual price change per product (for cooldown + smart delay). One query, not N.
    const lastChangeByProduct = new Map<
      string,
      { at: Date; prev: number | null; next: number | null }
    >();
    if (engineProductIds.length > 0) {
      const changeLogs = await (this.prisma as any).repricerLog.findMany({
        where: { orgId, productId: { in: engineProductIds }, nextPrice: { not: null } },
        orderBy: { createdAt: 'desc' },
        select: { productId: true, createdAt: true, prevPrice: true, nextPrice: true },
        take: 10_000,
      });
      for (const l of changeLogs ?? []) {
        const pid = String(l.productId);
        if (lastChangeByProduct.has(pid)) continue; // first = most recent
        lastChangeByProduct.set(pid, {
          at: l.createdAt instanceof Date ? l.createdAt : new Date(l.createdAt),
          prev: l.prevPrice != null ? Number(l.prevPrice) : null,
          next: l.nextPrice != null ? Number(l.nextPrice) : null,
        });
      }
    }
    const smartDelayMinutes = (() => {
      const raw = Number(process.env.REPRICER_SMART_DELAY_MINUTES);
      return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 10;
    })();
    const amazonSellerIds = this.amazonRetailSellerIds(marketplaceId);

    let processed = 0;
    for (const row of selected) {
      const preset = (row as any).ruleSetId
        ? ((row as any).ruleSet ?? activeFallback)
        : null;
      if (!preset) {
        const skuHardMin =
          (row as any).minListPrice != null ? Number((row as any).minListPrice) : null;
        const listed =
          row.product?.currentListedPrice != null ? Number(row.product.currentListedPrice) : null;
        const inv = row.product?.inventory;
        const outOfStock =
          inv != null && Number(inv.totalQty ?? 0) <= 0 && Number(inv.availableQty ?? 0) <= 0;
        const floor =
          skuHardMin != null && Number.isFinite(skuHardMin) && skuHardMin > 0
            ? Math.ceil(skuHardMin * 100) / 100
            : null;
        if (
          floor != null &&
          listed != null &&
          Number.isFinite(listed) &&
          listed + 0.009 < floor &&
          !outOfStock &&
          opts?.dryRun === false &&
          creds &&
          sellerId
        ) {
          const sku = String(row.product?.sku ?? '');
          try {
            await this.patchAmazonListingPrice(
              creds,
              sellerId,
              sku,
              floor,
              row.product?.productType != null ? String(row.product.productType) : null,
              { orgId, asin: row.product?.asin != null ? String(row.product.asin) : null },
            );
            await this.prisma.product.update({
              where: { id: row.product.id },
              data: { currentListedPrice: floor as any, currentListedPriceUpdatedAt: new Date() } as any,
            });
            await (this.prisma as any).repricerLog.create({
              data: {
                orgId,
                productId: row.productId,
                sku,
                kind: 'decision',
                message: `Raised to SKU minimum ${listed.toFixed(2)} → ${floor.toFixed(2)} (no pricing rule).`,
                prevPrice: listed,
                nextPrice: floor,
                context: { dryRun: false, skuMinOnly: true },
              },
            });
          } catch (e) {
            await (this.prisma as any).repricerLog.create({
              data: {
                orgId,
                productId: row.productId,
                sku,
                kind: 'error',
                message: `SKU minimum raise failed: ${e instanceof Error ? e.message : String(e)}`,
                prevPrice: listed,
                nextPrice: floor,
                context: { dryRun: false, skuMinOnly: true },
              },
            });
          }
        }
        const skuHardMaxOnly =
          (row as any).maxListPrice != null ? Number((row as any).maxListPrice) : null;
        if (
          skuHardMaxOnly != null &&
          Number.isFinite(skuHardMaxOnly) &&
          skuHardMaxOnly > 0 &&
          listed != null &&
          Number.isFinite(listed) &&
          listed > skuHardMaxOnly + 0.009 &&
          (floor == null || skuHardMaxOnly + 0.009 >= floor) &&
          !outOfStock &&
          opts?.dryRun === false &&
          creds &&
          sellerId
        ) {
          const cap = Math.floor(skuHardMaxOnly * 100) / 100;
          const sku = String(row.product?.sku ?? '');
          try {
            await this.patchAmazonListingPrice(
              creds,
              sellerId,
              sku,
              cap,
              row.product?.productType != null ? String(row.product.productType) : null,
              { orgId, asin: row.product?.asin != null ? String(row.product.asin) : null },
            );
            await this.prisma.product.update({
              where: { id: row.product.id },
              data: { currentListedPrice: cap as any, currentListedPriceUpdatedAt: new Date() } as any,
            });
            await (this.prisma as any).repricerLog.create({
              data: {
                orgId,
                productId: row.productId,
                sku,
                kind: 'decision',
                message: `Lowered to SKU maximum ${listed.toFixed(2)} → ${cap.toFixed(2)} (no pricing rule).`,
                prevPrice: listed,
                nextPrice: cap,
                context: { dryRun: false, skuMaxOnly: true },
              },
            });
          } catch (e) {
            await (this.prisma as any).repricerLog.create({
              data: {
                orgId,
                productId: row.productId,
                sku,
                kind: 'error',
                message: `SKU maximum lower failed: ${e instanceof Error ? e.message : String(e)}`,
                prevPrice: listed,
                nextPrice: cap,
                context: { dryRun: false, skuMaxOnly: true },
              },
            });
          }
        }
        processed += 1;
        continue;
      }

      // For now, use rule1 only (step chaining not executed yet).
      const minProfit = preset.rule1MinProfit != null ? Number(preset.rule1MinProfit) : null;
      const maxProfit = preset.rule1MaxProfit != null ? Number(preset.rule1MaxProfit) : null;
      const ruleFloor =
        preset.rule1MinListPrice != null ? Number(preset.rule1MinListPrice) : null;
      const skuHardMin =
        (row as any).minListPrice != null ? Number((row as any).minListPrice) : null;
      const floors = [ruleFloor, skuHardMin].filter(
        (n): n is number => n != null && Number.isFinite(n) && n > 0,
      );
      const minListPriceRule = floors.length ? Math.max(...floors) : null;
      const ruleCeil =
        preset.rule1MaxListPrice != null ? Number(preset.rule1MaxListPrice) : null;
      const skuHardMax =
        (row as any).maxListPrice != null ? Number((row as any).maxListPrice) : null;
      const ceilings = [ruleCeil, skuHardMax].filter(
        (n): n is number => n != null && Number.isFinite(n) && n > 0,
      );
      const maxListPriceRule = ceilings.length ? Math.min(...ceilings) : null;
      const minRoiPct = preset.rule1MinRoiPct != null ? Number(preset.rule1MinRoiPct) : null;
      const maxRoiPct = preset.rule1MaxRoiPct != null ? Number(preset.rule1MaxRoiPct) : null;
      const strategy = String(preset.rule1Strategy ?? '').trim();
      const beatType = String(preset.rule1BeatType ?? '').trim();
      const beatValue = preset.rule1BeatValue != null ? Number(preset.rule1BeatValue) : null;
      const pr = String(preset.rule1PriceReference ?? 'buy_box').toLowerCase();
      const priceRef =
        pr === 'best_offer'
          ? 'best_offer'
          : pr === 'next_best_offer'
            ? 'next_best_offer'
            : 'buy_box';

      // Seller-level filters (require GetItemOffers, which carries per-offer seller detail).
      const onlyWhenBuyBoxFba = Boolean(preset.rule1OnlyWhenBuyBoxFba);
      const ignoreAmazon = Boolean(preset.rule1IgnoreAmazon);
      const ignoreFbm = Boolean(preset.rule1IgnoreFbm);
      const minSellerFeedbackPct =
        preset.rule1MinSellerFeedbackPct != null
          ? Number(preset.rule1MinSellerFeedbackPct)
          : null;
      const ignoreSellerViewsEnabled = Boolean(preset.rule1IgnoreSellerViewsEnabled);
      const minSellerRatingCount =
        ignoreSellerViewsEnabled && preset.rule1IgnoreSellerViewsBelow != null
          ? Number(preset.rule1IgnoreSellerViewsBelow)
          : null;
      const ignoreSellerIdSet = new Set<string>(
        (Array.isArray(preset.rule1IgnoreSellerIds) ? preset.rule1IgnoreSellerIds : [])
          .map((s: unknown) => String(s).trim())
          .filter((s: string) => s.length > 0),
      );
      const needOffers =
        Boolean(creds) &&
        (strategy === 'smart_repricing' ||
          ignoreFbm ||
          ignoreAmazon ||
          onlyWhenBuyBoxFba ||
          ignoreSellerIdSet.size > 0 ||
          minSellerFeedbackPct != null ||
          minSellerRatingCount != null);

      // Rule expiry + cooldown gates.
      // Cooldown still blocks competitive drops / at-target churn, but we always compute bounds so
      // a later fee update (order estimate or Finances) can raise price through cooldown when the
      // listing sits under the min ROI / profit floor.
      const ruleEndsAt = preset.rule1EndsAt ? new Date(preset.rule1EndsAt) : null;
      const ruleExpired =
        ruleEndsAt != null && !Number.isNaN(ruleEndsAt.getTime()) && ruleEndsAt.getTime() < Date.now();
      const cooldownMinutes =
        preset.rule1CooldownMinutes != null ? Number(preset.rule1CooldownMinutes) : null;
      const smartDelayEnabled = Boolean(preset.rule1SmartDelayEnabled);
      const lastChange = lastChangeByProduct.get(String(row.product?.id ?? '')) ?? null;
      const minutesSinceLastChange =
        lastChange != null ? (Date.now() - lastChange.at.getTime()) / 60_000 : null;
      const inCooldown =
        cooldownMinutes != null &&
        cooldownMinutes > 0 &&
        minutesSinceLastChange != null &&
        minutesSinceLastChange < cooldownMinutes;

      // Stock gate: only reprice ASINs we positively know are in stock.
      // Skip only when inventory is known AND zero (don't punish listings without an FBA inventory row).
      const invTotalQty = Number((row.product as any)?.inventory?.totalQty);
      const invAvailQty = Number((row.product as any)?.inventory?.availableQty);
      const hasInventoryRow = (row.product as any)?.inventory != null;
      const knownOutOfStock =
        hasInventoryRow &&
        (!Number.isFinite(invTotalQty) || invTotalQty <= 0) &&
        (!Number.isFinite(invAvailQty) || invAvailQty <= 0);

      const p = row.product;
      const sku = String(p?.sku ?? '');
      const asin = p?.asin ? String(p.asin) : null;
      const current = p?.currentListedPrice != null ? Number(p.currentListedPrice) : null;
      const costRaw = p?.costOfGoods != null ? Number(p.costOfGoods) : null;
      const cost = this.isSuspiciousCogs(costRaw, current) ? null : costRaw;
      const financesSnapRow = financesSnapEngine.get(p.id) ?? null;
      const feeQuote = this.sellerFeeQuote(current, p, financesSnapRow, feeVat);
      const feeAtPriceModel = (price: number): number | null => feeQuote.at(price);
      const fee = feeAtPriceModel(
        current != null && Number.isFinite(current) && current > 0 ? current : 0,
      );
      // External listing price drift logging is noisy during normal operation (syncs/manual edits/etc).
      // Keep disabled by default; enable only when debugging with REPRICER_LOG_EXTERNAL_DRIFT=true.
      const driftRaw = (process.env.REPRICER_LOG_EXTERNAL_DRIFT ?? '').toLowerCase();
      const logDrift = ['1', 'true', 'yes', 'on'].includes(driftRaw);
      if (logDrift && current != null && Number.isFinite(current) && current > 0) {
        await this.maybeLogExternalListingPriceDrift(orgId, p.id, sku, current);
      }
      // The linear fee model can come out cheaper than the fee we already
      // treat as the seller's cost (product estimate vs order snapshot, whichever
      // is higher). Using the cheap model lets a 15% rule sit at ~12% on the
      // fee shown in the UI. Fall back to that higher flat fee for the floor.
      let boundsFeeModel = feeQuote.model;
      if (
        boundsFeeModel &&
        fee != null &&
        Number.isFinite(fee) &&
        current != null &&
        Number.isFinite(current) &&
        current > 0
      ) {
        const modelled = Math.abs(boundsFeeModel.k * current + boundsFeeModel.b);
        if (modelled + 0.05 < Math.abs(fee)) boundsFeeModel = null;
      }
      const bounds = this.computeBounds({
        cost,
        fee,
        minProfit,
        maxProfit,
        minRoiPct,
        maxRoiPct,
        minListPrice: minListPriceRule,
        maxListPrice: maxListPriceRule,
        feeModel: boundsFeeModel,
      });

      let message = '';
      let logKind: 'decision' | 'error' = 'decision';
      let nextPrice: number | null = null;
      let walkedUp = false;
      let walkArm = false;
      let buyBoxPrice: number | null = null;
      let weOwnBuyBox = false;
      let bestOfferPrice: number | null = null;
      let refPrice: number | null = null;
      let skipNoBuyBox = false;
      let skipMessageOverride: string | null = null;
      let usedOffers = false;
      let offersWithin2Pct: number | null = null;
      let gateReason: string | null = null;
      let shadowOnly = false;
      let protectionFloor: number | null = minListPriceRule;
      if (ruleExpired) {
        gateReason = 'rule_expired';
        message = 'No change: pricing rule end date has passed (rule paused).';
        nextPrice = current;
      } else if (knownOutOfStock || Boolean((row as any).shadowOnly)) {
        const hypoAtRaw = (row.product as any)?.hypotheticalListPriceUpdatedAt;
        const hypoAt = hypoAtRaw ? new Date(hypoAtRaw) : null;
        const hypoFresh =
          hypoAt != null &&
          !Number.isNaN(hypoAt.getTime()) &&
          Date.now() - hypoAt.getTime() < hypoEveryMs;
        if (hypoFresh && !(row as any).shadowOnly) {
          gateReason = 'out_of_stock';
          message = 'No change: out of stock — repricer only adjusts in-stock listings.';
          nextPrice = current;
        } else if (hypoFresh && (row as any).shadowOnly) {
          gateReason = 'hypothetical_fresh';
          message = 'Hypothetical price still fresh (no Amazon stock).';
          nextPrice = current;
        } else {
          shadowOnly = true;
        }
      } else if (!bounds) {
        message = this.isSuspiciousCogs(costRaw, current)
          ? 'Skipped: suspiciously low COGS for this SKU (fix COGS and retry).'
          : 'Skipped: missing COGS (needed to compute ROI/profit bounds).';
      } else if (bounds.minPrice != null && bounds.maxPrice != null && bounds.maxPrice < bounds.minPrice) {
        message = 'Skipped: bounds invalid (max < min).';
      } else if (current == null || !Number.isFinite(current) || current <= 0) {
        message = 'Skipped: missing current listed price.';
      } else {
        if (creds && asin && strategy && strategy !== 'no_buy_box') {
          let t: { buyBox: number | null; bestOffer: number | null; nextBestOffer: number | null } | null =
            null;
          // Seller-level filters need per-offer detail → GetItemOffers. Fall back to
          // competitive pricing if offers are unavailable so repricing never breaks.
          if (needOffers) {
            try {
              const ores = await this.spApiClient.getItemOffersForAsin(creds, {
                marketplaceId,
                asin,
              });
              const ot = this.parseItemOffersTargets(ores as any, {
                sellerId,
                ignoreFbm,
                ignoreAmazon,
                amazonSellerIds,
                ignoreSellerIds: ignoreSellerIdSet,
                minSellerFeedbackPct,
                minSellerRatingCount,
              });
              if (ot.hadOffers) {
                weOwnBuyBox = ot.weOwnBuyBox;
                if (onlyWhenBuyBoxFba && ot.buyBoxIsFba === false) {
                  skipNoBuyBox = true;
                  skipMessageOverride =
                    'No change: buy box is not FBA (rule: only reprice when buy box is FBA).';
                } else if (ot.keptCount === 0) {
                  skipNoBuyBox = true;
                  skipMessageOverride =
                    'No change: no eligible competitor offers after filters (FBM/Amazon/seller rules).';
                } else {
                  t = {
                    buyBox: ot.buyBox,
                    bestOffer: ot.bestOffer,
                    nextBestOffer: ot.nextBestOffer,
                  };
                  usedOffers = true;
                }
                if (current != null && Number.isFinite(current) && current > 0) {
                  offersWithin2Pct = countOffersWithin2Pct(ot.keptPrices ?? [], Number(current));
                }
              }
            } catch {
              t = null; // fall back to competitive pricing
            }
          }
          try {
            if (!skipNoBuyBox && !t) {
              const res = await this.spApiClient.getCompetitivePricingForASINs(creds, {
                marketplaceId,
                asins: [asin],
              });
              t = this.parseCompetitivePricingTargets(res as any);
            }
            if (!skipNoBuyBox && t) {
            buyBoxPrice = t.buyBox;
            bestOfferPrice = t.bestOffer;
            const bestOk =
              bestOfferPrice != null && Number.isFinite(bestOfferPrice) && bestOfferPrice > 0;
            const buyBoxOk = buyBoxPrice != null && Number.isFinite(buyBoxPrice) && buyBoxPrice > 0;
            // No featured buy box: still reprice when the rule explicitly uses lowest competitive offer.
            if (!buyBoxOk) {
              if ((priceRef === 'best_offer' || priceRef === 'next_best_offer') && bestOk) {
                skipNoBuyBox = false;
                // If we don't have a buy box, we can't reliably infer the "next" anchor; fall back to best offer.
                refPrice = bestOfferPrice;
              } else {
                // buy_box reference (or no usable competitive low) → do not infer a target without a buy box.
                skipNoBuyBox = true;
                refPrice = null;
              }
            } else {
              // Buy box can sit above the market while CompetitivePrices includes lower offers.
              // Respect the user's configured reference:
              // - buy_box: use featured buy box price
              // - best_offer: use lowest competitive offer (fallback to buy box only when best-offer is unavailable)
              // - next_best_offer: if the lowest offer equals our current price, anchor to the next offer above (or buy box when available)
              const chosenBySetting =
                priceRef === 'best_offer'
                  ? bestOfferPrice
                  : priceRef === 'next_best_offer'
                    ? (() => {
                        const best = bestOfferPrice;
                        const next = t.nextBestOffer;
                        if (
                          best != null &&
                          current != null &&
                          Number.isFinite(current) &&
                          Math.round(best * 100) === Math.round(Number(current) * 100) &&
                          next != null &&
                          next > best
                        ) {
                          return next;
                        }
                        return bestOfferPrice ?? buyBoxPrice;
                      })()
                    : buyBoxPrice;
              refPrice = chosenBySetting ?? buyBoxPrice ?? bestOfferPrice ?? null;

              // If "best offer" equals our current price, we can get stuck at the bottom
              // (CompetitivePrices can include our own offer). When the buy box has moved up,
              // allow the reference to follow up so we can raise price too.
              if (
                (priceRef === 'best_offer' || priceRef === 'next_best_offer') &&
                refPrice != null &&
                buyBoxOk &&
                buyBoxPrice != null &&
                current != null &&
                Number.isFinite(current) &&
                Math.round(refPrice * 100) === Math.round(Number(current) * 100) &&
                buyBoxPrice > refPrice
              ) {
                refPrice = buyBoxPrice;
              }
            }
            }
          } catch {
            buyBoxPrice = null;
            bestOfferPrice = null;
            refPrice = null;
          }
        }

        let target = current;
        if (
          !skipNoBuyBox &&
          strategy &&
          strategy !== 'no_buy_box' &&
          refPrice != null &&
          refPrice > 0
        ) {
          if (strategy === 'match_buy_box') {
            target = refPrice;
          } else if (strategy === 'beat_buy_box') {
            if (beatType === 'percent' && beatValue != null && Number.isFinite(beatValue)) {
              target = refPrice * (1 - Math.max(0, beatValue) / 100);
            } else if (beatValue != null && Number.isFinite(beatValue)) {
              target = refPrice - Math.max(0, beatValue);
            } else {
              // No X configured — same as matching the reference (avoid silently leaving price unchanged).
              target = refPrice;
            }
          } else if (strategy === 'stay_above_buy_box') {
            if (beatType === 'percent' && beatValue != null && Number.isFinite(beatValue)) {
              target = refPrice * (1 + Math.max(0, beatValue) / 100);
            } else if (beatValue != null && Number.isFinite(beatValue)) {
              target = refPrice + Math.max(0, beatValue);
            } else {
              target = refPrice;
            }
          }
        }

        const minP = bounds.minPrice ?? null;
        const maxP = bounds.maxPrice ?? null;
        let clamped = target;
        if (minP != null && clamped < minP) clamped = minP;
        if (maxP != null && clamped > maxP) clamped = maxP;
        if (clamped < 0.01) clamped = 0.01;
        if (!Number.isFinite(clamped)) {
          nextPrice = null;
        } else {
          // Rounding matters for ROI/profit bounds. If we are at the minimum bound, rounding down
          // can put us just below min ROI/profit. So:
          // - min bound: round UP to the nearest penny
          // - max bound: round DOWN to the nearest penny
          // - otherwise: normal rounding
          const nearMin = minP != null && clamped <= minP + 1e-9;
          const nearMax = maxP != null && clamped >= maxP - 1e-9;
          if (nearMin && minP != null) nextPrice = Math.ceil(minP * 100) / 100;
          else if (nearMax && maxP != null) nextPrice = Math.floor(maxP * 100) / 100;
          else nextPrice = Math.round(clamped * 100) / 100;

          // Safety: keep within bounds after rounding.
          if (minP != null && nextPrice < minP) nextPrice = Math.ceil(minP * 100) / 100;
          if (maxP != null && nextPrice > maxP) nextPrice = Math.floor(maxP * 100) / 100;
        }

        // Hard safety: min ROI/profit must hold at the chosen nextPrice.
        // Fees can be price-dependent (Finances snapshot scaling), so recompute at the candidate price
        // and bump upward until the constraints are satisfied (or hit max bound).
        if (
          nextPrice != null &&
          bounds &&
          (minRoiPct != null || minProfit != null) &&
          cost != null &&
          Number.isFinite(cost) &&
          cost > 0
        ) {
          const feeAt = (price: number): number => {
            const outFee = feeAtPriceModel(price);
            return outFee != null && Number.isFinite(outFee) ? Math.abs(Number(outFee)) : 0;
          };
          const meets = (price: number) => {
            const feeAbs = feeAt(price);
            const profitAbs = price - feeAbs - Number(cost);
            const roiPctNow = (profitAbs / Number(cost)) * 100;
            const okProfit = minProfit == null || !Number.isFinite(minProfit) ? true : profitAbs >= Number(minProfit) - 1e-9;
            const okRoi = minRoiPct == null || !Number.isFinite(minRoiPct) ? true : roiPctNow >= Number(minRoiPct) - 1e-9;
            return okProfit && okRoi;
          };

          if (!meets(nextPrice)) {
            const maxAllowed = maxP != null ? Math.floor(maxP * 100) / 100 : null;
            let lo = nextPrice;
            let hi =
              maxAllowed != null
                ? maxAllowed
                : Math.max(nextPrice, Number(cost) * 5); // loose cap when no explicit max

            // If even the max cannot satisfy, we'll keep the computed price but mark it as error in logs later.
            if (maxAllowed != null && !meets(maxAllowed)) {
              // leave nextPrice as-is; message will reflect ROI and bounds.
            } else {
              // Binary search in pennies for the smallest price that satisfies constraints.
              // Work in integer pennies to avoid floating drift.
              let loP = Math.round(lo * 100);
              let hiP = Math.round(hi * 100);
              // Ensure hi satisfies; if not and no max bound, expand a bit.
              if (maxAllowed == null) {
                let expansions = 0;
                while (expansions < 10 && !meets(hiP / 100)) {
                  hiP = Math.min(hiP * 2, Math.round(Number(cost) * 1000)); // hard stop
                  expansions += 1;
                }
              }
              if (meets(hiP / 100)) {
                while (loP + 1 < hiP) {
                  const mid = Math.floor((loP + hiP) / 2);
                  if (meets(mid / 100)) hiP = mid;
                  else loP = mid;
                }
                nextPrice = hiP / 100;
              }
            }
          }
        }

        const walkCeiling = walkUpCeiling({
          maxListPrice:
            maxListPriceRule != null && Number.isFinite(maxListPriceRule) ? maxListPriceRule : null,
          boundsMaxPrice: bounds?.maxPrice ?? null,
          keepaAvg90: await this.keepaAvg90ForWalkUp({
            product: p,
            marketplaceId,
            due:
              current != null &&
              (row as any).priceWalkUpAt != null &&
              Date.now() - new Date((row as any).priceWalkUpAt).getTime() >= 6 * 60 * 60 * 1000,
          }),
          multiple: walkUpKeepaMultiple(String(p.id)),
        });
        const skipSmartWalkUp =
          strategy === 'smart_repricing' &&
          shouldSkipMarketWalkUp({
            weOwnBuyBox,
            current,
            buyBoxPrice,
            lowestCompetitor: bestOfferPrice,
          });
        const walked = skipSmartWalkUp
          ? { nextPrice, walked: false, arm: false }
          : applyPriceWalkUp({
              productId: String(p.id),
              current,
              nextPrice,
              ceiling: walkCeiling,
              lastWalkUpAt: (row as any).priceWalkUpAt
                ? new Date((row as any).priceWalkUpAt)
                : null,
              now: new Date(),
            });
        nextPrice =
          strategy === 'smart_repricing'
            ? capWalkUpAtMarket({
                weOwnBuyBox,
                current,
                nextPrice: walked.nextPrice,
                buyBoxPrice,
                lowestCompetitor: bestOfferPrice,
              })
            : walked.nextPrice;
        walkedUp = walked.walked && nextPrice != null && current != null && nextPrice > current + 0.005;
        walkArm = walked.arm;
        if (walkArm && (row as any).id) {
          await (this.prisma as any).repricerSelectedSku.update({
            where: { id: (row as any).id },
            data: { priceWalkUpAt: new Date() },
          });
        }

        // Smart delay: hold off chasing a competitor's price DROP for a short window
        // (anti price-war). Upward moves are always allowed. Disabled if smartDelayEnabled is off.
        if (
          !shadowOnly &&
          smartDelayEnabled &&
          !skipNoBuyBox &&
          nextPrice != null &&
          current != null &&
          Number.isFinite(nextPrice) &&
          nextPrice < current &&
          minutesSinceLastChange != null &&
          minutesSinceLastChange < smartDelayMinutes
        ) {
          skipNoBuyBox = true;
          skipMessageOverride = `No change: smart delay holding price drop (${Math.floor(
            minutesSinceLastChange,
          )}m of ${smartDelayMinutes}m).`;
        }

        // Cooldown: block flat/down moves. Allow upward raises when updated fees push the
        // min ROI / profit floor above the current list price (estimate or settled feedback).
        if (
          !shadowOnly &&
          inCooldown &&
          !skipNoBuyBox &&
          nextPrice != null &&
          current != null &&
          Number.isFinite(nextPrice) &&
          Number.isFinite(current)
        ) {
          const nextPence = Math.round(nextPrice * 100);
          const curPence = Math.round(current * 100);
          if (nextPence <= curPence) {
            gateReason = 'cooldown';
            message = `No change: within cooldown window (${cooldownMinutes}m since last change).`;
            nextPrice = current;
          } else {
            gateReason = gateReason ?? 'fee_floor_raise';
          }
        }

        if (cogsFrozen(cost, current)) {
          nextPrice = current;
          gateReason = 'cogs_freeze';
          message = 'No change: COGS missing or not believable, so the price is frozen.';
        } else if (current != null && Number.isFinite(current)) {
          const buffer =
            preset.minProfitBuffer != null && Number(preset.minProfitBuffer) > 0
              ? Number(preset.minProfitBuffer)
              : 2;
          const floor = protectedFloor({
            cost,
            feeModel: boundsFeeModel,
            flatFee: fee,
            skuMin: minListPriceRule,
            minRoiPct,
            minProfit,
            buffer,
          });
          protectionFloor = floor ?? minListPriceRule;
          let proposed = nextPrice;
          if (strategy === 'smart_repricing' && floor != null) {
            const snap = await this.readSmartSnapshot(orgId, p, marketplaceId);
            const keepaAvg = snap?.keepaAvg90Price != null ? Number(snap.keepaAvg90Price) : null;
            const ceiling = smartCeiling(
              maxListPriceRule != null && Number.isFinite(maxListPriceRule) ? maxListPriceRule : null,
              keepaAvg,
            );
            const month = new Date().getUTCMonth() + 1;
            const q4 = q4Multiplier(
              month,
              preset.smartQ4Multiplier != null ? Number(preset.smartQ4Multiplier) : 1.5,
            );
            const daysLeft = preset.smartSellBy
              ? Math.ceil((new Date(preset.smartSellBy).getTime() - Date.now()) / 86_400_000)
              : month === 12
                ? Math.ceil((Date.UTC(new Date().getUTCFullYear(), 11, 20) - Date.now()) / 86_400_000)
                : null;
            const stock = Number((p as any)?.inventory?.totalQty ?? 0);
            const sold = Number(snap?.ourUnitsSold30d ?? 0);
            const daily =
              sold / 30 * q4;
            const cover = daily > 0 ? stock / daily : null;
            const decision = decideSmart({
              current: Number(current),
              normalTarget: proposed,
              protectedFloor: floor,
              ceiling,
              weOwnBuyBox,
              offerCount: snap?.fbaOfferCount != null ? Number(snap.fbaOfferCount) : null,
              offersWithin2Pct,
              buyBoxPrice:
                buyBoxPrice ?? (snap?.buyBoxPrice != null ? Number(snap.buyBoxPrice) : null),
              lowestCompetitor: bestOfferPrice,
              stayHigh: Boolean((row as any).stayHigh),
              offersWithin5Pct: snap?.offersWithin5Pct != null ? Number(snap.offersWithin5Pct) : null,
              estMonthlySales: snap?.estMonthlySales != null ? Number(snap.estMonthlySales) : null,
              daysOfCover: cover,
              daysLeft,
              hoursSinceRaise: (row as any).priceWalkUpAt
                ? (Date.now() - new Date((row as any).priceWalkUpAt).getTime()) / 3_600_000
                : null,
              salesFellByHalf: false,
              stepUpPct: preset.smartStepUpPct != null ? Number(preset.smartStepUpPct) : 3,
              hasSnapshot: snap != null,
            });
            proposed = decision.price;
            gateReason = decision.reason;
          }
          const guarded = enforceProtection({
            current,
            proposed,
            floor,
            maxDropPct: preset.smartMaxDropPct != null ? Number(preset.smartMaxDropPct) : 3,
            inCooldown,
          });
          if (guarded.price == null) {
            nextPrice = current;
            gateReason = 'blocked_below_floor';
            message = 'No change: price blocked because it would go under the protected floor.';
          } else {
            nextPrice = guarded.price;
            if (guarded.reason) gateReason = guarded.reason;
          }
          if (skuHardMax != null && Number.isFinite(skuHardMax) && skuHardMax > 0) {
            const capped = applySkuMax(nextPrice, skuHardMax, floor);
            if (
              capped != null &&
              nextPrice != null &&
              Math.round(capped * 100) !== Math.round(nextPrice * 100)
            ) {
              nextPrice = capped;
              gateReason = 'sku_max';
            } else if (capped != null) {
              nextPrice = capped;
            }
            if (
              current != null &&
              Number.isFinite(current) &&
              current > skuHardMax + 0.009 &&
              (floor == null || skuHardMax + 0.009 >= floor)
            ) {
              nextPrice = Math.floor(skuHardMax * 100) / 100;
              gateReason = 'sku_max';
            }
          }
        }

        const skipWouldRaiseFloor =
          skipNoBuyBox &&
          nextPrice != null &&
          current != null &&
          Number.isFinite(nextPrice) &&
          Math.round(Number(nextPrice) * 100) > Math.round(Number(current) * 100);

        if (skipNoBuyBox && !skipWouldRaiseFloor) {
          message = skipMessageOverride ?? RepricerService.SKIP_NO_BUY_BOX_UNCHANGED_MSG;
          nextPrice = current;
        }
        if (skuHardMax != null && Number.isFinite(skuHardMax) && skuHardMax > 0) {
          const capSource = nextPrice ?? current;
          const capped = applySkuMax(capSource, skuHardMax, protectionFloor);
          if (
            capped != null &&
            current != null &&
            Math.round(capped * 100) !== Math.round(Number(capSource ?? current) * 100)
          ) {
            nextPrice = capped;
            gateReason = 'sku_max';
          } else if (capped != null && nextPrice != null) {
            nextPrice = capped;
          }
          if (
            current != null &&
            Number.isFinite(current) &&
            current > skuHardMax + 0.009 &&
            (protectionFloor == null || skuHardMax + 0.009 >= protectionFloor)
          ) {
            nextPrice = Math.floor(skuHardMax * 100) / 100;
            gateReason = 'sku_max';
            if (skipNoBuyBox) {
              message = `Lowered to SKU maximum ${current.toFixed(2)} → ${nextPrice.toFixed(2)}.`;
              skipNoBuyBox = false;
            }
          }
        }
        if (skipNoBuyBox && !skipWouldRaiseFloor) {
          nextPrice = current;
        } else if (
          nextPrice != null &&
          current != null &&
          Number.isFinite(nextPrice) &&
          Math.round(Number(nextPrice) * 100) !== Math.round(Number(current) * 100)
        ) {
          if (skipWouldRaiseFloor) {
            gateReason = 'fee_floor_raise';
          }
          const refLabel =
            priceRef === 'best_offer'
              ? 'bestOffer'
              : priceRef === 'next_best_offer'
                ? 'nextBest'
                : 'buyBox';
          const detail = skipWouldRaiseFloor
            ? 'fee_floor_raise'
            : walkedUp
              ? `walk-up 3%${refPrice != null ? `, ${refLabel}=${refPrice.toFixed(2)}` : ''}`
              : `${strategy || 'bounds-only'}${refPrice != null ? `, ${refLabel}=${refPrice.toFixed(2)}` : ''}`;
          const isLive = opts?.dryRun === false;
          if (shadowOnly) {
            await this.prisma.product.update({
              where: { id: p.id },
              data: {
                hypotheticalListPrice: nextPrice as any,
                hypotheticalListPriceUpdatedAt: new Date(),
              } as any,
            });
            message = `Hypothetical price saved at ${nextPrice.toFixed(2)} (no Amazon stock — listing not changed). (${detail})`;
            gateReason = 'hypothetical';
            if (walkedUp && (row as any).id) {
              await (this.prisma as any).repricerSelectedSku.update({
                where: { id: (row as any).id },
                data: { priceWalkUpAt: new Date() },
              });
            }
          } else if (isLive) {
            if (!creds || !sellerId) {
              logKind = 'error';
              message =
                'LIVE: missing Amazon credentials or seller ID; cannot update listing on Amazon.';
            } else {
              try {
                await this.patchAmazonListingPrice(
                  creds,
                  sellerId,
                  sku,
                  nextPrice,
                  p?.productType != null ? String(p.productType) : null,
                  { orgId, asin },
                );
                void this.stockAlerts?.notePricePush(orgId, true).catch(() => undefined);
                const feeAbs =
                  feeAtPriceModel(Number(nextPrice)) ??
                  (fee != null && Number.isFinite(Number(fee)) ? Math.abs(Number(fee)) : null);
                const roiPct =
                  cost != null &&
                  Number.isFinite(Number(cost)) &&
                  Number(cost) > 0 &&
                  feeAbs != null &&
                  Number.isFinite(nextPrice)
                    ? ((Number(nextPrice) - feeAbs - Number(cost)) / Number(cost)) * 100
                    : null;
                message = `Amazon listing price updated ${current.toFixed(2)} → ${nextPrice.toFixed(2)} (${detail})${
                  roiPct != null && Number.isFinite(roiPct) ? ` • roi≈${(Math.round(roiPct * 10) / 10).toFixed(1)}%` : ''
                }.`;
                const now = new Date();
                await this.prisma.product.update({
                  where: { id: p.id },
                  data: { currentListedPrice: nextPrice as any, currentListedPriceUpdatedAt: now } as any,
                });
                if (walkedUp && (row as any).id) {
                  await (this.prisma as any).repricerSelectedSku.update({
                    where: { id: (row as any).id },
                    data: { priceWalkUpAt: now },
                  });
                }
              } catch (e) {
                logKind = 'error';
                message = `LIVE: Amazon price update failed: ${e instanceof Error ? e.message : String(e)}`;
                void this.stockAlerts?.notePricePush(orgId, false).catch(() => undefined);
              }
            }
          } else {
            const feeAbs =
              feeAtPriceModel(Number(nextPrice)) ??
              (fee != null && Number.isFinite(Number(fee)) ? Math.abs(Number(fee)) : null);
            const roiPct =
              cost != null &&
              Number.isFinite(Number(cost)) &&
              Number(cost) > 0 &&
              feeAbs != null &&
              Number.isFinite(nextPrice)
                ? ((Number(nextPrice) - feeAbs - Number(cost)) / Number(cost)) * 100
                : null;
            message = `DRY-RUN: would update price from ${current.toFixed(2)} → ${nextPrice.toFixed(2)} (${detail})${
              roiPct != null && Number.isFinite(roiPct) ? ` • roi≈${(Math.round(roiPct * 10) / 10).toFixed(1)}%` : ''
            }.`;
            // Default false: do not write our DB-only price when not PATCHing Amazon (avoids "SB shows new price, Seller Central doesn't").
            const simulate = (process.env.REPRICER_SIMULATE_PRICE_UPDATE ?? 'false').toLowerCase();
            if (opts?.dryRun !== false && ['1', 'true', 'yes'].includes(simulate)) {
              const now = new Date();
              await this.prisma.product.update({
                where: { id: p.id },
                data: { currentListedPrice: nextPrice as any, currentListedPriceUpdatedAt: now } as any,
              });
            }
          }
        } else {
          message = shadowOnly
            ? `Hypothetical price unchanged at ${Number(current).toFixed(2)} (no Amazon stock — listing not changed).`
            : 'No change: current price already satisfies rules/bounds.';
          nextPrice = current;
          if (shadowOnly && p?.id) {
            await this.prisma.product.update({
              where: { id: p.id },
              data: {
                hypotheticalListPrice: current as any,
                hypotheticalListPriceUpdatedAt: new Date(),
              } as any,
            });
            gateReason = 'hypothetical';
          }
        }
      }

      const logContext = {
        dryRun: opts?.dryRun !== false,
        liveAmazonUpdate: opts?.dryRun === false,
        rule: 'rule1',
        strategy,
        priceReference: priceRef,
        buyBoxPrice,
        weOwnBuyBox,
        bestOfferPrice,
        refPrice,
        minProfit,
        maxProfit,
        minListPrice: minListPriceRule,
        maxListPrice: maxListPriceRule,
        minRoiPct,
        maxRoiPct,
        cost,
        fee,
        feeModel: feeQuote.model
          ? {
              k: Math.round(feeQuote.model.k * 1e6) / 1e6,
              b: Math.round(feeQuote.model.b * 100) / 100,
            }
          : null,
        bounds: bounds ?? null,
        ruleSetId: preset.id,
        ruleSetName: preset.name ?? null,
        skipNoBuyBox,
        usedOffers,
        gateReason,
        filters: {
          ignoreFbm,
          ignoreAmazon,
          onlyWhenBuyBoxFba,
          ignoreSellerIds: Array.from(ignoreSellerIdSet),
          minSellerFeedbackPct,
          minSellerRatingCount,
          cooldownMinutes,
          smartDelayEnabled,
          ruleEndsAt: ruleEndsAt ? ruleEndsAt.toISOString() : null,
        },
        stock: hasInventoryRow
          ? { totalQty: invTotalQty, availableQty: invAvailQty }
          : null,
      };

      const unchangedNumeric =
        logKind === 'decision' &&
        current != null &&
        Number.isFinite(current) &&
        (nextPrice == null ||
          !Number.isFinite(nextPrice) ||
          Math.round(Number(nextPrice) * 100) === Math.round(Number(current) * 100));

      const isAnchoredUnchanged =
        unchangedNumeric && RepricerService.isIdleChurnLogMessage(message);

      const unchangedReason =
        skipNoBuyBox || message === RepricerService.SKIP_NO_BUY_BOX_UNCHANGED_MSG
          ? 'no_buy_box'
          : 'at_target';

      if (isAnchoredUnchanged) {
        const now = new Date();
        const anchoredContext = {
          ...logContext,
          unchangedAnchor: true,
          unchangedReason,
        };
        const existing = await this.findAnchoredUnchangedLogRow(orgId, p.id);
        let anchorId: string;
        if (existing) {
          anchorId = existing.id;
          try {
            await (this.prisma as any).repricerLog.update({
              where: { id: existing.id },
              data: {
                lastCheckedAt: now,
                message: RepricerService.ANCHORED_UNCHANGED_CURRENT_MSG,
                sku,
                prevPrice: current as any,
                nextPrice: null,
                context: anchoredContext as any,
              },
            });
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            const missingLastChecked =
              /\blast_checked_at\b/i.test(msg) || /no such column.*last_checked_at/i.test(msg);
            if (!missingLastChecked) throw e;
            // Older DB: update without lastCheckedAt.
            await (this.prisma as any).repricerLog.update({
              where: { id: existing.id },
              data: {
                message: RepricerService.ANCHORED_UNCHANGED_CURRENT_MSG,
                sku,
                prevPrice: current as any,
                nextPrice: null,
                context: anchoredContext as any,
              },
              // Avoid selecting missing columns (e.g. last_checked_at) on older DBs.
              select: { id: true },
            });
          }
        } else {
          let created: any;
          try {
            created = await (this.prisma as any).repricerLog.create({
              data: {
                orgId,
                productId: p.id,
                sku,
                kind: logKind,
                message: RepricerService.ANCHORED_UNCHANGED_CURRENT_MSG,
                prevPrice: current as any,
                nextPrice: null,
                lastCheckedAt: now,
                context: anchoredContext as any,
              },
            });
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            const missingLastChecked =
              /\blast_checked_at\b/i.test(msg) || /no such column.*last_checked_at/i.test(msg);
            if (!missingLastChecked) throw e;
            // Older DB: create without lastCheckedAt.
            created = await (this.prisma as any).repricerLog.create({
              data: {
                orgId,
                productId: p.id,
                sku,
                kind: logKind,
                message: RepricerService.ANCHORED_UNCHANGED_CURRENT_MSG,
                prevPrice: current as any,
                nextPrice: null,
                context: anchoredContext as any,
              },
              // Avoid selecting missing columns (e.g. last_checked_at) on older DBs.
              select: { id: true },
            });
          }
          anchorId = created.id;
        }
        await this.deleteStaleUnchangedRepricerLogsExcept(orgId, p.id, anchorId);
      } else {
        await this.deleteAnchoredUnchangedLogsForProduct(orgId, p.id);
        let created: any;
        try {
          created = await (this.prisma as any).repricerLog.create({
            data: {
              orgId,
              productId: p.id,
              sku,
              kind: logKind,
              message,
              prevPrice: current,
              nextPrice: nextPrice != null && nextPrice !== current ? nextPrice : null,
              context: logContext as any,
            },
          });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const missingLastChecked =
            /\blast_checked_at\b/i.test(msg) || /no such column.*last_checked_at/i.test(msg);
          if (!missingLastChecked) throw e;
          // Older DB: avoid selecting missing columns (e.g. last_checked_at) by using a minimal select.
          created = await (this.prisma as any).repricerLog.create({
            data: {
              orgId,
              productId: p.id,
              sku,
              kind: logKind,
              message,
              prevPrice: current,
              nextPrice: nextPrice != null && nextPrice !== current ? nextPrice : null,
              context: logContext as any,
            },
            select: { id: true },
          });
        }
        await this.deleteStaleUnchangedRepricerLogsExcept(orgId, p.id, created.id);
      }
      processed += 1;
    }

    await this.touchRepricerEngineAt(orgId);
    await this.pruneRepricerLogsForOrg(orgId);
    return { ok: true, orgId, processed };
  }

  /**
   * Prevent repricer logs from growing without bound.
   *
   * Policy (configurable):
   * - Delete rows older than REPRICER_LOG_RETENTION_DAYS (default 30)
   * - Keep at most REPRICER_LOG_RETENTION_MAX_PER_ORG rows per org (default 2000)
   *
   * Non-fatal: failures here must never break repricing.
   */
  private async pruneRepricerLogsForOrg(orgId: string) {
    const daysRaw = Number(process.env.REPRICER_LOG_RETENTION_DAYS);
    const maxRaw = Number(process.env.REPRICER_LOG_RETENTION_MAX_PER_ORG);
    const retentionDays = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.floor(daysRaw) : 30;
    const maxPerOrg = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : 2000;

    try {
      const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
      await (this.prisma as any).repricerLog.deleteMany({
        where: { orgId, createdAt: { lt: cutoff } },
      });
    } catch (e) {
      this.logger.warn(
        `[repricer] log retention (days) cleanup failed for org ${orgId}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }

    try {
      const total = await (this.prisma as any).repricerLog.count({ where: { orgId } });
      const extra = total - maxPerOrg;
      if (extra <= 0) return;

      const oldest = await (this.prisma as any).repricerLog.findMany({
        where: { orgId },
        orderBy: { createdAt: 'asc' },
        take: extra,
        select: { id: true },
      });
      const ids = (oldest ?? []).map((r: { id: string }) => r.id).filter(Boolean);
      if (ids.length > 0) {
        await (this.prisma as any).repricerLog.deleteMany({ where: { id: { in: ids } } });
      }
    } catch (e) {
      this.logger.warn(
        `[repricer] log retention (max) cleanup failed for org ${orgId}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  private async touchRepricerEngineAt(orgId: string) {
    try {
      // Raw UPDATE: Prisma `organization.update` can fail when the DB is behind `schema.prisma`
      // (e.g. missing `fixed_costs_software_items`) because the client still materializes the full model.
      const now = new Date();
      await this.prisma.$executeRaw(
        Prisma.sql`UPDATE organizations SET repricer_last_engine_at = ${now} WHERE id = ${orgId}`,
      );
    } catch (e) {
      this.logger.warn(
        `[repricer] could not set repricerLastEngineAt for org ${orgId}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /**
   * READ-ONLY export of the org's repricer cohort for server-to-server review
   * (GET /api/repricer/export-api-key). SELECT-only Prisma calls (findMany / findUnique /
   * findFirst / count / groupBy / the existing read-only finances snapshot query). No SP-API
   * or Keepa calls, no writes, no log pruning, no engine side effects, and no snapshot refresh.
   *
   * Floor/ceiling are recomputed with the same fee-model + bounds maths the engine uses
   * (rule 1 only, as the engine does today), plus the protected floor introduced with
   * Smart Repricing.
   */
  async exportForApiKey(
    orgId: string,
    opts: { take: number; cursor?: string | null; enabledOnly?: boolean },
  ) {
    const take = Math.max(1, Math.min(REPRICER_EXPORT_MAX_TAKE, Math.floor(opts.take || 1)));
    const userIds = await this.getOrgMemberUserIds(orgId);
    const prisma = this.prisma as any;
    const feeVat = await this.amazonService.resolveOrgAmazonFeeVatPolicy(orgId);

    const where: any = {
      orgId,
      ...(opts.enabledOnly ? { enabled: true } : {}),
      // Defence in depth: the product must belong to a member of this org.
      product: { userId: { in: userIds.length ? userIds : ['__none__'] } },
    };

    const [totalSelected, rows, ruleRows, ruleCounts, org] = await Promise.all([
      prisma.repricerSelectedSku.count({ where }),
      prisma.repricerSelectedSku.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: take + 1,
        ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
        select: {
          id: true,
          enabled: true,
          ruleSetId: true,
          previousRuleSetId: true,
          minListPrice: true,
          priceWalkUpAt: true,
          createdAt: true,
          updatedAt: true,
          product: {
            select: {
              id: true,
              sku: true,
              asin: true,
              title: true,
              costOfGoods: true,
              estimatedAmazonFeePerUnit: true,
              estimatedReferralFeePerUnit: true,
              estimatedFbaFeePerUnit: true,
              estimatedDigitalServiceFeePerUnit: true,
              estimatedAmazonFeeUpdatedAt: true,
              currentListedPrice: true,
              currentListedPriceUpdatedAt: true,
              hypotheticalListPrice: true,
              hypotheticalListPriceUpdatedAt: true,
              feeEstimateRawJson: true,
              inventory: {
                select: {
                  totalQty: true,
                  availableQty: true,
                  inboundQty: true,
                  reservedQty: true,
                },
              },
            },
          },
        },
      }),
      prisma.repricerRuleSet.findMany({ where: { orgId }, orderBy: { updatedAt: 'desc' } }),
      prisma.repricerSelectedSku.groupBy({
        by: ['ruleSetId'],
        where: { orgId, enabled: true, ruleSetId: { not: null } },
        _count: { _all: true },
      }),
      prisma.organization
        .findUnique({
          where: { id: orgId },
          select: {
            repricerLastEngineAt: true,
            vatRegistrationType: true,
            vatEffectiveDate: true,
            vatRatePct: true,
            vatFlatRatePct: true,
            vatCostsIncludeVat: true,
          },
        })
        .catch(() => null),
    ]);

    const hasMore = (rows ?? []).length > take;
    const pageRows = (rows ?? []).slice(0, take);
    const nextCursor = hasMore ? String(pageRows[pageRows.length - 1].id) : null;

    const serializeRule = (r: any) => {
      const s = this.serializeRuleRow(r);
      return {
        ...s,
        minProfitBuffer: toNumOrNull(r.minProfitBuffer),
        smartStepUpPct: toNumOrNull(r.smartStepUpPct),
        smartMaxDropPct: toNumOrNull(r.smartMaxDropPct),
        smartSellBy: r.smartSellBy ? new Date(r.smartSellBy).toISOString() : null,
        smartQ4Multiplier: toNumOrNull(r.smartQ4Multiplier),
        rule2: {
          ...s.rule2,
          minListPrice: toNumOrNull(r.rule2MinListPrice),
          maxListPrice: toNumOrNull(r.rule2MaxListPrice),
        },
      };
    };
    const counts = new Map<string, number>();
    for (const c of ruleCounts ?? []) {
      if (c.ruleSetId) counts.set(String(c.ruleSetId), c._count._all);
    }
    const ruleById = new Map<string, any>();
    for (const r of ruleRows ?? []) ruleById.set(String(r.id), r);
    const activePreset = (ruleRows ?? []).find((r: any) => r.isActive) ?? null;

    const productIds = pageRows
      .map((r: any) => String(r.product?.id ?? ''))
      .filter((id: string) => id.length > 0);

    const memberUserIds = userIds.length ? userIds : ['__none__'];
    const [financesSnaps, latestLogs, latestChanges, snapshots, autoEnrollLogs] = productIds.length
      ? await Promise.all([
          this.amazonService.getLatestFinancesFeeSnapshotsForProducts(userIds, productIds),
          prisma.repricerLog.findMany({
            where: { orgId, productId: { in: productIds } },
            orderBy: [{ createdAt: 'desc' }],
            distinct: ['productId'],
            select: {
              productId: true,
              kind: true,
              message: true,
              prevPrice: true,
              nextPrice: true,
              context: true,
              createdAt: true,
              lastCheckedAt: true,
            },
          }),
          prisma.repricerLog.findMany({
            where: { orgId, productId: { in: productIds }, nextPrice: { not: null } },
            orderBy: [{ createdAt: 'desc' }],
            distinct: ['productId'],
            select: { productId: true, prevPrice: true, nextPrice: true, createdAt: true, kind: true },
          }),
          // SELECT only — do not refresh or call Keepa.
          prisma.repricerMarketSnapshot.findMany({
            where: { orgId, productId: { in: productIds } },
            select: {
              productId: true,
              estMonthlySales: true,
              fbaOfferCount: true,
              offersWithin5Pct: true,
              buyBoxPrice: true,
              keepaAvg90Price: true,
              ourBuyBoxShare30d: true,
              ourStock: true,
              ourUnitsSold30d: true,
              refreshedAt: true,
            },
          }),
          prisma.repricerAutoEnrollLog.findMany({
            where: { orgId, productId: { in: productIds } },
            select: {
              productId: true,
              firstEnrolledAt: true,
              optedOutAt: true,
              reason: true,
            },
          }),
        ])
      : [new Map(), [], [], [], []];

    const [mpRows, healthRow, sellerAccount, planningRows, returnRows, shipmentRows] = await Promise.all([
      productIds.length
        ? prisma.inventoryByMarketplace.findMany({
            where: { userId: { in: memberUserIds }, productId: { in: productIds } },
            select: {
              productId: true,
              unfulfillableQty: true,
              researchingQty: true,
              expiredQty: true,
              fulfillableQty: true,
              warehouseDamagedQty: true,
              listingStatus: true,
              listingHasOffer: true,
              rawJson: true,
            },
          })
        : Promise.resolve([]),
      prisma.orgAmazonHealth.findUnique({
        where: { orgId },
        select: {
          lastSpApiError: true,
          lastSpApiErrorAt: true,
          lastSuccessfulPricePushAt: true,
          ordersLastSyncedAt: true,
        },
      }),
      prisma.sellerAccount.findFirst({
        where: { userId: { in: memberUserIds }, marketplace: 'amazon', isActive: true },
        orderBy: { ordersLastSyncedAt: 'desc' },
        select: { ordersLastSyncedAt: true },
      }),
      prisma.fbaInventoryPlanningRow.findMany({
        where: { userId: { in: memberUserIds } },
        select: {
          sku: true,
          availableQty: true,
          age91To180Qty: true,
          age181To270Qty: true,
          age271To365Qty: true,
          age365PlusQty: true,
          expirationDate: true,
        },
      }),
      prisma.fbaCustomerReturn.findMany({
        where: { userId: { in: memberUserIds } },
        select: { quantity: true, disposition: true, detailedDisposition: true },
      }),
      prisma.shipment.findMany({
        where: { userId: { in: memberUserIds } },
        select: {
          shipmentStatus: true,
          deliveryDate: true,
          itemLines: {
            select: { quantityShipped: true, quantityReceived: true, quantityDamaged: true },
          },
        },
      }),
    ]);

    const stockByProduct = new Map<
      string,
      { unfulfillableQty: number; researchingQty: number; expiredQty: number; reason: string | null }
    >();
    let strandedListingCount = 0;
    let lostDamagedQty = 0;
    for (const row of mpRows ?? []) {
      const breakdown = parseUnfulfillableBreakdown(row.rawJson);
      const reason = formatUnfulfillableReasons(breakdown);
      const prev = stockByProduct.get(String(row.productId)) ?? {
        unfulfillableQty: 0,
        researchingQty: 0,
        expiredQty: 0,
        reason: null,
      };
      prev.unfulfillableQty += Number(row.unfulfillableQty ?? 0);
      prev.researchingQty += Number(row.researchingQty ?? 0);
      prev.expiredQty += Number(row.expiredQty ?? 0);
      if (!prev.reason && reason) prev.reason = reason;
      stockByProduct.set(String(row.productId), prev);
      if (
        listingLooksStranded({
          fulfillableQty: Number(row.fulfillableQty ?? 0),
          listingStatus: row.listingStatus ?? null,
          listingHasOffer: row.listingHasOffer ?? null,
        })
      ) {
        strandedListingCount += 1;
      }
      lostDamagedQty += Number(row.researchingQty ?? 0) + Number(row.warehouseDamagedQty ?? 0);
    }
    const nowExport = new Date();
    let agedInventoryQty = 0;
    let expiringQty = 0;
    for (const row of planningRows ?? []) {
      agedInventoryQty += approachingAgedQty(row) + agedSurchargeQty(row);
      if (expiringWithinDays(row.expirationDate, nowExport, 60)) {
        expiringQty += Math.max(1, Number(row.availableQty ?? 0));
      }
    }
    let unsellableReturnQty = 0;
    for (const row of returnRows ?? []) {
      if (isUnsellableReturnDisposition(row.detailedDisposition || row.disposition)) {
        unsellableReturnQty += Number(row.quantity ?? 0);
      }
    }
    let inboundProblemCount = 0;
    for (const shipment of shipmentRows ?? []) {
      const status = String(shipment.shipmentStatus ?? '').toUpperCase();
      const late =
        ['IN_TRANSIT', 'DELIVERED', 'CHECKED_IN', 'RECEIVING'].includes(status) &&
        shipment.deliveryDate != null &&
        nowExport.getTime() - new Date(shipment.deliveryDate).getTime() > 10 * 24 * 60 * 60 * 1000;
      for (const line of shipment.itemLines ?? []) {
        const closedShort =
          ['CLOSED', 'CANCELLED', 'DELETED'].includes(status) &&
          Number(line.quantityReceived ?? 0) < Number(line.quantityShipped ?? 0);
        if (late || closedShort || Number(line.quantityDamaged ?? 0) > 0) inboundProblemCount += 1;
      }
    }

    const logByProduct = new Map<string, any>();
    for (const l of latestLogs ?? []) logByProduct.set(String(l.productId), l);
    const changeByProduct = new Map<string, any>();
    for (const l of latestChanges ?? []) changeByProduct.set(String(l.productId), l);
    const snapByProduct = new Map<string, any>();
    for (const s of snapshots ?? []) snapByProduct.set(String(s.productId), s);
    const autoEnrollByProduct = new Map<string, any>();
    for (const row of autoEnrollLogs ?? []) autoEnrollByProduct.set(String(row.productId), row);

    const skus = pageRows.map((row: any) => {
      const p = row.product ?? {};
      const preset = row.ruleSetId ? ruleById.get(String(row.ruleSetId)) ?? null : null;
      const current = toNumOrNull(p.currentListedPrice);
      const costRaw = toNumOrNull(p.costOfGoods);
      const suspicious = this.isSuspiciousCogs(costRaw, current);
      const cost = suspicious ? null : costRaw;

      // --- fee model: same selection as runEngineForOrg (sellerFeeQuote + VAT policy) ---
      const financesSnapRow = (financesSnaps as Map<string, any>).get(String(p.id)) ?? null;
      const feeQuote = this.sellerFeeQuote(current, p, financesSnapRow, feeVat);
      const feeAtPrice = (price: number): number | null => feeQuote.at(price);
      const feeAtCurrent = feeAtPrice(current != null && current > 0 ? current : 0);
      let boundsFeeModel = feeQuote.model;
      const settledFinances = financesSnapRow?.feesSource === 'finances';

      // --- bounds (rule 1, as the engine) ---
      const r1 = (k: string) => (preset ? toNumOrNull(preset[k]) : null);
      const minProfit = r1('rule1MinProfit');
      const maxProfit = r1('rule1MaxProfit');
      const minRoiPct = r1('rule1MinRoiPct');
      const maxRoiPct = r1('rule1MaxRoiPct');
      const ruleFloor = r1('rule1MinListPrice');
      const ruleCeil = r1('rule1MaxListPrice');
      const skuMin = toNumOrNull(row.minListPrice);
      const skuMax = toNumOrNull(row.maxListPrice);
      const floors = [ruleFloor, skuMin].filter((n): n is number => n != null && n > 0);
      const minListPriceRule = floors.length ? Math.max(...floors) : null;
      const ceilCandidates = [ruleCeil, skuMax].filter((n): n is number => n != null && n > 0);
      const maxListPriceRule = ceilCandidates.length ? Math.min(...ceilCandidates) : null;

      if (boundsFeeModel && feeAtCurrent != null && current != null && current > 0) {
        const modelled = Math.abs(boundsFeeModel.k * current + boundsFeeModel.b);
        if (modelled + 0.05 < Math.abs(feeAtCurrent)) boundsFeeModel = null;
      }
      const bounds = preset
        ? this.computeBounds({
            cost,
            fee: feeAtCurrent,
            minProfit,
            maxProfit,
            minRoiPct,
            maxRoiPct,
            minListPrice: minListPriceRule,
            maxListPrice: maxListPriceRule,
            feeModel: boundsFeeModel,
          })
        : null;

      let boundsStatus: string;
      if (!preset) boundsStatus = 'no_rule_assigned';
      else if (suspicious) boundsStatus = 'suspicious_cogs';
      else if (cost == null || cost <= 0) boundsStatus = 'missing_cogs';
      else if (!bounds) boundsStatus = 'invalid_bounds';
      else boundsStatus = 'ok';

      let floor: number | null = bounds?.minPrice != null ? Math.ceil(bounds.minPrice * 100) / 100 : null;
      const ceiling: number | null =
        bounds?.maxPrice != null ? Math.floor(bounds.maxPrice * 100) / 100 : null;
      if (floor != null && cost != null && cost > 0 && (minRoiPct != null || minProfit != null)) {
        const meets = (price: number) => {
          const f = feeAtPrice(price);
          const profit = price - (f != null && Number.isFinite(f) ? Math.abs(f) : 0) - cost;
          const okProfit = minProfit == null || profit >= minProfit - 1e-9;
          const okRoi = minRoiPct == null || (profit / cost) * 100 >= minRoiPct - 1e-9;
          return okProfit && okRoi;
        };
        floor = smallestPriceMeeting(floor, ceiling, cost, meets);
      }

      const buffer =
        preset && r1('minProfitBuffer') != null && (r1('minProfitBuffer') as number) > 0
          ? (r1('minProfitBuffer') as number)
          : 2;
      const protFloor =
        preset && !suspicious
          ? protectedFloor({
              cost,
              feeModel: boundsFeeModel,
              flatFee: feeAtCurrent,
              skuMin: minListPriceRule,
              minRoiPct,
              minProfit,
              buffer,
            })
          : null;

      const profitAtCurrent =
        current != null && cost != null && feeAtCurrent != null ? current - feeAtCurrent - cost : null;
      const inv = p.inventory ?? null;
      const ruleEndsAt = preset?.rule1EndsAt ? new Date(preset.rule1EndsAt) : null;
      const lastChange = changeByProduct.get(String(p.id)) ?? null;
      const latestLog = summarizeRepricerLogForExport(logByProduct.get(String(p.id)) ?? null);
      const strategy = String(preset?.rule1Strategy ?? '').trim();
      const smartEnabled = strategy === 'smart_repricing';
      const snap = snapByProduct.get(String(p.id)) ?? null;

      return {
        selectedSkuId: String(row.id),
        productId: String(p.id ?? ''),
        sku: String(p.sku ?? ''),
        asin: p.asin ?? null,
        title: p.title ?? null,
        enabled: Boolean(row.enabled),
        engineWillProcess: Boolean(row.enabled) && row.ruleSetId != null,
        autoEnroll: (() => {
          const log = autoEnrollByProduct.get(String(p.id)) ?? null;
          return {
            firstEnrolledAt: log?.firstEnrolledAt ?? null,
            optedOutAt: log?.optedOutAt ?? null,
            reason: log?.reason ?? null,
          };
        })(),
        stock: inv
          ? {
              totalQty: toNumOrNull(inv.totalQty),
              availableQty: toNumOrNull(inv.availableQty),
              inboundQty: toNumOrNull(inv.inboundQty),
              reservedQty: toNumOrNull(inv.reservedQty),
              unfulfillableQty: stockByProduct.get(String(p.id))?.unfulfillableQty ?? 0,
              unfulfillableReason: stockByProduct.get(String(p.id))?.reason ?? null,
              researchingQty: stockByProduct.get(String(p.id))?.researchingQty ?? 0,
              expiredQty: stockByProduct.get(String(p.id))?.expiredQty ?? 0,
            }
          : null,
        cogs: costRaw,
        cogsSuspicious: suspicious,
        currentListedPrice: current,
        currentListedPriceUpdatedAt: p.currentListedPriceUpdatedAt ?? null,
        hypotheticalListPrice: toNumOrNull(p.hypotheticalListPrice),
        hypotheticalListPriceUpdatedAt: p.hypotheticalListPriceUpdatedAt ?? null,
        feeModel: {
          source: settledFinances ? 'finances_settled' : 'product_estimate',
          linear: boundsFeeModel != null,
          referralRate: null,
          k: boundsFeeModel != null ? Math.round(boundsFeeModel.k * 1e6) / 1e6 : null,
          b: boundsFeeModel != null ? round2(boundsFeeModel.b) : null,
          includeFeeVat: Boolean(feeVat?.includeFeeVat),
          vatRatePct: feeVat?.vatRatePct ?? null,
          flatFeePerUnit: null,
          productEstimate: {
            referralFeePerUnit: toNumOrNull(p.estimatedReferralFeePerUnit),
            fbaFeePerUnit: toNumOrNull(p.estimatedFbaFeePerUnit),
            digitalServiceFeePerUnit: toNumOrNull(p.estimatedDigitalServiceFeePerUnit),
            totalFeePerUnit: toNumOrNull(p.estimatedAmazonFeePerUnit),
            updatedAt: p.estimatedAmazonFeeUpdatedAt ?? null,
          },
          feeAtCurrentPrice: round2(feeAtCurrent),
        },
        profitAtCurrentPrice: round2(profitAtCurrent),
        roiPctAtCurrentPrice:
          profitAtCurrent != null && cost != null && cost > 0 ? round2((profitAtCurrent / cost) * 100) : null,
        bounds: {
          status: boundsStatus,
          floor,
          ceiling,
          protectedFloor: protFloor,
          skuMinListPrice: skuMin,
          skuMaxListPrice: null, // no per-SKU ceiling exists in the schema
          ruleMinListPrice: ruleFloor,
          ruleMaxListPrice: ruleCeil,
          vatDeducted: false,
        },
        smart: {
          enabled: smartEnabled,
          previousRuleSetId: row.previousRuleSetId ?? null,
          lastDecisionReason: latestLog?.gateReason ?? latestLog?.holdReason ?? null,
          protectedFloor: protFloor,
          minProfitBuffer: preset ? buffer : null,
          stepUpPct: r1('smartStepUpPct'),
          maxDropPct: r1('smartMaxDropPct'),
          sellBy: preset?.smartSellBy ? new Date(preset.smartSellBy).toISOString() : null,
          q4Multiplier: r1('smartQ4Multiplier'),
          priceWalkUpAt: row.priceWalkUpAt ?? null,
          snapshot: snap
            ? {
                estMonthlySales: toNumOrNull(snap.estMonthlySales),
                fbaOfferCount: toNumOrNull(snap.fbaOfferCount),
                offersWithin5Pct: toNumOrNull(snap.offersWithin5Pct),
                buyBoxPrice: toNumOrNull(snap.buyBoxPrice),
                keepaAvg90Price: toNumOrNull(snap.keepaAvg90Price),
                ourBuyBoxShare30d: toNumOrNull(snap.ourBuyBoxShare30d),
                ourStock: toNumOrNull(snap.ourStock),
                ourUnitsSold30d: toNumOrNull(snap.ourUnitsSold30d),
                refreshedAt: snap.refreshedAt ?? null,
              }
            : null,
        },
        rule: preset
          ? {
              ...serializeRule(preset),
              assignedSkuCount: counts.get(String(preset.id)) ?? 0,
              rule1Expired: ruleEndsAt != null && ruleEndsAt.getTime() < Date.now(),
            }
          : null,
        latestLog,
        lastPriceChange: lastChange
          ? {
              at: lastChange.createdAt ?? null,
              kind: String(lastChange.kind ?? ''),
              prevPrice: toNumOrNull(lastChange.prevPrice),
              nextPrice: toNumOrNull(lastChange.nextPrice),
            }
          : null,
      };
    });

    return {
      generatedAt: new Date().toISOString(),
      readOnly: true,
      repricerLastEngineAt: org?.repricerLastEngineAt ?? null,
      engine: repricerEngineSettingsForExport(process.env),
      vat: serializeVatSettingsForExport(org),
      ruleLibrary: {
        activePresetId: activePreset?.id ?? null,
        presets: (ruleRows ?? []).map((r: any) => ({
          ...serializeRule(r),
          assignedSkuCount: counts.get(String(r.id)) ?? 0,
        })),
      },
      page: { take, returned: skus.length, totalSelected, nextCursor },
      health: {
        ordersLastSyncedAt: sellerAccount?.ordersLastSyncedAt ?? healthRow?.ordersLastSyncedAt ?? null,
        lastSpApiError: healthRow?.lastSpApiError
          ? { message: healthRow.lastSpApiError, at: healthRow.lastSpApiErrorAt }
          : null,
        lastSuccessfulPricePushAt: healthRow?.lastSuccessfulPricePushAt ?? null,
      },
      stockProblems: {
        unfulfillableQty: [...stockByProduct.values()].reduce((n, r) => n + r.unfulfillableQty, 0),
        researchingQty: [...stockByProduct.values()].reduce((n, r) => n + r.researchingQty, 0),
        inboundProblemCount,
        strandedListingCount,
        unsellableReturnQty,
        expiringQty,
        expiredQty: [...stockByProduct.values()].reduce((n, r) => n + r.expiredQty, 0),
        agedInventoryQty,
        lostDamagedQty,
      },
      skus,
    };
  }
}
