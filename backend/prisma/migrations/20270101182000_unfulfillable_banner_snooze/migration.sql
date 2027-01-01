-- AlterTable
ALTER TABLE "stock_alert_cursors" ADD COLUMN "banner_snoozed_until" TIMESTAMP(3);
ALTER TABLE "stock_alert_cursors" ADD COLUMN "banner_snoozed_qty" INTEGER NOT NULL DEFAULT 0;
