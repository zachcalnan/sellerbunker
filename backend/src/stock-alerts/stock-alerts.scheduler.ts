import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { StockAlertsService } from './stock-alerts.service';

@Injectable()
export class StockAlertsScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StockAlertsScheduler.name);
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private reportTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly alerts: StockAlertsService,
  ) {}

  onModuleInit(): void {
    const enabled = (process.env.ENABLE_AMAZON_SYNC_SCHEDULER ?? 'true').toLowerCase();
    if (!['1', 'true', 'yes'].includes(enabled)) return;
    this.healthTimer = setInterval(() => void this.refreshHealth(), 15 * 60 * 1000);
    this.reportTimer = setInterval(() => void this.pullReports(), 6 * 60 * 60 * 1000);
    setTimeout(() => void this.refreshHealth(), 20_000);
  }

  onModuleDestroy(): void {
    if (this.healthTimer) clearInterval(this.healthTimer);
    if (this.reportTimer) clearInterval(this.reportTimer);
  }

  private async orgIds(): Promise<string[]> {
    const rows = await this.prisma.organizationMembership.findMany({
      where: { user: { sellerAccounts: { some: { marketplace: 'amazon', isActive: true } } } },
      select: { orgId: true },
      distinct: ['orgId'],
    });
    return rows.map((r) => r.orgId);
  }

  private async refreshHealth() {
    if (this.running) return;
    this.running = true;
    try {
      for (const orgId of await this.orgIds()) {
        await this.alerts.persistHealth(orgId).catch(() => undefined);
        await this.alerts.evaluateAfterInventorySync(orgId).catch(() => undefined);
        await this.alerts.evaluateAfterShipmentSync(orgId).catch(() => undefined);
        await this.alerts.evaluateReturns(orgId).catch(() => undefined);
      }
    } catch (e) {
      this.logger.warn(e instanceof Error ? e.message : String(e));
    } finally {
      this.running = false;
    }
  }

  private async pullReports() {
    for (const orgId of await this.orgIds()) {
      await this.alerts.syncProblemReports(orgId).catch((e) => {
        this.logger.warn(
          `[stock-alerts] report sync failed org=${orgId}: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
    }
  }
}
