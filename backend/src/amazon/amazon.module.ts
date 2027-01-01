import { Module, forwardRef } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { AmazonController } from './amazon.controller';
import { AmazonUnfulfillableApiKeyController } from './amazon-unfulfillable-api-key.controller';
import { AmazonService } from './amazon.service';
import { AmazonSpApiClient } from './sp-api.client';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';
import { ClerkModule } from '../clerk/clerk.module';
import { UsersModule } from '../users/users.module';
import { AmazonSyncService } from './amazon-sync.service';
import { AmazonSyncProcessor } from './amazon-sync.processor';
import { AmazonOrdersHotSyncProcessor } from './amazon-orders-hot-sync.processor';
import { AmazonExtendedHistoryBootstrap } from './amazon-extended-history.bootstrap';
import { AmazonOrderLineFeeBackfillBootstrap } from './amazon-order-line-fee-backfill.bootstrap';
import { RepricerModule } from '../repricer/repricer.module';
import { GoogleSheetsClient } from './google-sheets.client';
import { PurchaseSheetOrderWriteService } from './purchase-sheet-order-write.service';
import { PurchaseSheetCheckoutAddressService } from './purchase-sheet-checkout-address.service';
import { PurchaseScreenshotExtractService } from './purchase-screenshot-extract.service';
import { ProductFinderService } from './product-finder.service';
import { PrepBillingSheetService } from './prep-billing-sheet.service';
import { PrepCenterInboundSheetService } from './prep-center-inbound-sheet.service';
import { PrepCenterUnshippedService } from './prep-center-unshipped.service';
import { StockCostSheetReadService } from './stock-cost-sheet-read.service';
import { PushModule } from '../push/push.module';
import { KeepaClient } from './keepa.client';
import { DealCheckService } from './deal-check.service';
import { FbaReimbursementSyncScheduler } from './fba-reimbursement-sync.scheduler';
import { LwaSecretAlertService } from './lwa-secret-alert.service';
import { SpApiHealthSink } from './sp-api-health.sink';
import { StockAlertsModule } from '../stock-alerts/stock-alerts.module';

@Module({
  imports: [
    PrismaModule,
    RedisModule,
    ClerkModule,
    UsersModule,
    forwardRef(() => RepricerModule),
    forwardRef(() => StockAlertsModule),
    PushModule,
    BullModule.registerQueue(
      { name: 'amazon-sync' },
      // Separate queue so listing-price / fee jobs cannot starve sale push.
      { name: 'amazon-orders-hot' },
    ),
  ],
  controllers: [AmazonController, AmazonUnfulfillableApiKeyController],
  providers: [
    AmazonService,
    AmazonSpApiClient,
    LwaSecretAlertService,
    SpApiHealthSink,
    AmazonSyncService,
    AmazonSyncProcessor,
    AmazonOrdersHotSyncProcessor,
    AmazonExtendedHistoryBootstrap,
    AmazonOrderLineFeeBackfillBootstrap,
    GoogleSheetsClient,
    PurchaseSheetOrderWriteService,
    PurchaseSheetCheckoutAddressService,
    PurchaseScreenshotExtractService,
    ProductFinderService,
    PrepBillingSheetService,
    PrepCenterInboundSheetService,
    PrepCenterUnshippedService,
    StockCostSheetReadService,
    KeepaClient,
    DealCheckService,
    FbaReimbursementSyncScheduler,
  ],
  exports: [
    AmazonService,
    AmazonSpApiClient,
    SpApiHealthSink,
    AmazonSyncService,
    PurchaseSheetOrderWriteService,
    PurchaseSheetCheckoutAddressService,
    PrepCenterInboundSheetService,
    StockCostSheetReadService,
    DealCheckService,
    KeepaClient,
  ],
})
export class AmazonModule {}
