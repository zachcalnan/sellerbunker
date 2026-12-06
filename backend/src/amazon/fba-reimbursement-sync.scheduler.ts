import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { AmazonService } from './amazon.service';
import { AmazonSyncService } from './amazon-sync.service';

/**
 * Pulls the FBA reimbursements report on a timer. The amazon-sync Bull queue is
 * often backed up, so this does not go through that queue.
 */
@Injectable()
export class FbaReimbursementSyncScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FbaReimbursementSyncScheduler.name);
  private interval: ReturnType<typeof setInterval> | null = null;
  private bootTimeout: ReturnType<typeof setTimeout> | null = null;
  private running = false;

  constructor(
    private readonly amazonService: AmazonService,
    private readonly amazonSyncService: AmazonSyncService,
  ) {}

  onModuleInit(): void {
    const enabled = (process.env.ENABLE_AMAZON_SYNC_SCHEDULER ?? 'true').toLowerCase();
    if (!['1', 'true', 'yes'].includes(enabled)) return;
    const everyMs = Number(process.env.AMAZON_REIMBURSEMENTS_SYNC_EVERY_MS) || 60 * 60 * 1000;
    this.bootTimeout = setTimeout(() => void this.runOnce('boot'), 15_000);
    this.interval = setInterval(() => void this.runOnce('interval'), everyMs);
  }

  onModuleDestroy(): void {
    if (this.bootTimeout) clearTimeout(this.bootTimeout);
    if (this.interval) clearInterval(this.interval);
  }

  private async runOnce(reason: string): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const orgIds = await this.amazonSyncService.findAmazonOrgIdsForScheduledSync();
      this.logger.log(`[reimbursements] ${reason} sync for ${orgIds.length} org(s)`);
      for (const orgId of orgIds) {
        try {
          const result = await this.amazonService.syncFbaReimbursements(orgId);
          this.logger.log(
            `[reimbursements] org=${orgId} rows=${result.rows} skipped=${result.skipped}`,
          );
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          this.logger.error(`[reimbursements] org=${orgId} failed: ${msg}`);
        }
      }
    } finally {
      this.running = false;
    }
  }
}
