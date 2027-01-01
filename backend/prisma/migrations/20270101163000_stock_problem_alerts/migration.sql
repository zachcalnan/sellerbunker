-- AlterTable
ALTER TABLE "inventory_by_marketplace" ADD COLUMN "customer_damaged_qty" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "inventory_by_marketplace" ADD COLUMN "carrier_damaged_qty" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "inventory_by_marketplace" ADD COLUMN "defective_qty" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "inventory_by_marketplace" ADD COLUMN "distributor_damaged_qty" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "inventory_by_marketplace" ADD COLUMN "listing_status" TEXT;
ALTER TABLE "inventory_by_marketplace" ADD COLUMN "listing_has_offer" BOOLEAN;

-- CreateTable
CREATE TABLE "org_notification_preferences" (
    "org_id" TEXT NOT NULL,
    "unfulfillable_stock" BOOLEAN NOT NULL DEFAULT true,
    "researching_stock" BOOLEAN NOT NULL DEFAULT true,
    "inbound_shipment" BOOLEAN NOT NULL DEFAULT true,
    "stranded_listing" BOOLEAN NOT NULL DEFAULT true,
    "unsellable_return" BOOLEAN NOT NULL DEFAULT true,
    "expiring_stock" BOOLEAN NOT NULL DEFAULT true,
    "aged_inventory" BOOLEAN NOT NULL DEFAULT true,
    "lost_damaged_reimbursement" BOOLEAN NOT NULL DEFAULT true,
    "amazon_health" BOOLEAN NOT NULL DEFAULT true,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "org_notification_preferences_pkey" PRIMARY KEY ("org_id")
);

-- CreateTable
CREATE TABLE "stock_alert_cursors" (
    "id" TEXT NOT NULL,
    "org_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "subject_key" TEXT NOT NULL,
    "last_qty" INTEGER NOT NULL DEFAULT 0,
    "last_alerted_qty" INTEGER NOT NULL DEFAULT 0,
    "first_open_at" TIMESTAMP(3),
    "last_alert_at" TIMESTAMP(3),
    "reminder7_sent_at" TIMESTAMP(3),
    "reminder30_sent_at" TIMESTAMP(3),
    "resolved_at" TIMESTAMP(3),
    "payload" JSONB,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stock_alert_cursors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "org_amazon_health" (
    "org_id" TEXT NOT NULL,
    "last_sp_api_error" TEXT,
    "last_sp_api_error_at" TIMESTAMP(3),
    "last_sp_api_error_status" INTEGER,
    "last_successful_sp_api_at" TIMESTAMP(3),
    "last_successful_price_push_at" TIMESTAMP(3),
    "price_push_failing_since" TIMESTAMP(3),
    "orders_last_synced_at" TIMESTAMP(3),
    "banner_active" BOOLEAN NOT NULL DEFAULT false,
    "banner_reason" TEXT,
    "last_health_alert_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "org_amazon_health_pkey" PRIMARY KEY ("org_id")
);

-- CreateTable
CREATE TABLE "fba_customer_returns" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "return_key" TEXT NOT NULL,
    "sku" TEXT NOT NULL DEFAULT '',
    "asin" TEXT,
    "quantity" INTEGER NOT NULL DEFAULT 0,
    "disposition" TEXT NOT NULL DEFAULT '',
    "detailed_disposition" TEXT NOT NULL DEFAULT '',
    "reason" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT '',
    "return_date" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fba_customer_returns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fba_inventory_planning_rows" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "asin" TEXT,
    "marketplace_id" TEXT NOT NULL DEFAULT '',
    "available_qty" INTEGER NOT NULL DEFAULT 0,
    "age_91_to_180_qty" INTEGER NOT NULL DEFAULT 0,
    "age_181_to_270_qty" INTEGER NOT NULL DEFAULT 0,
    "age_271_to_365_qty" INTEGER NOT NULL DEFAULT 0,
    "age_365_plus_qty" INTEGER NOT NULL DEFAULT 0,
    "expiration_date" TIMESTAMP(3),
    "snapshot_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fba_inventory_planning_rows_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "stock_alert_cursors_org_id_kind_subject_key_key" ON "stock_alert_cursors"("org_id", "kind", "subject_key");
CREATE INDEX "stock_alert_cursors_org_id_kind_idx" ON "stock_alert_cursors"("org_id", "kind");
CREATE UNIQUE INDEX "fba_customer_returns_user_id_return_key_key" ON "fba_customer_returns"("user_id", "return_key");
CREATE INDEX "fba_customer_returns_user_id_idx" ON "fba_customer_returns"("user_id");
CREATE UNIQUE INDEX "fba_inventory_planning_rows_user_id_sku_marketplace_id_key" ON "fba_inventory_planning_rows"("user_id", "sku", "marketplace_id");
CREATE INDEX "fba_inventory_planning_rows_user_id_idx" ON "fba_inventory_planning_rows"("user_id");

ALTER TABLE "org_notification_preferences" ADD CONSTRAINT "org_notification_preferences_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "stock_alert_cursors" ADD CONSTRAINT "stock_alert_cursors_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "org_amazon_health" ADD CONSTRAINT "org_amazon_health_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "fba_customer_returns" ADD CONSTRAINT "fba_customer_returns_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "fba_inventory_planning_rows" ADD CONSTRAINT "fba_inventory_planning_rows_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
