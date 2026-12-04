ALTER TABLE "repricer_selected_skus" ADD COLUMN IF NOT EXISTS "previous_rule_set_id" TEXT;

ALTER TABLE "repricer_rule_sets" ADD COLUMN IF NOT EXISTS "min_profit_buffer" DECIMAL(14,2);
ALTER TABLE "repricer_rule_sets" ADD COLUMN IF NOT EXISTS "smart_step_up_pct" DECIMAL(7,2);
ALTER TABLE "repricer_rule_sets" ADD COLUMN IF NOT EXISTS "smart_max_drop_pct" DECIMAL(7,2);
ALTER TABLE "repricer_rule_sets" ADD COLUMN IF NOT EXISTS "smart_sell_by" TIMESTAMP(3);
ALTER TABLE "repricer_rule_sets" ADD COLUMN IF NOT EXISTS "smart_q4_multiplier" DECIMAL(7,2);

CREATE TABLE IF NOT EXISTS "repricer_market_snapshot" (
  "id" TEXT NOT NULL,
  "org_id" TEXT NOT NULL,
  "product_id" TEXT NOT NULL,
  "est_monthly_sales" INTEGER,
  "fba_offer_count" INTEGER,
  "offers_within_5pct" INTEGER,
  "buybox_price" DECIMAL(14,2),
  "keepa_avg90_price" DECIMAL(14,2),
  "our_buybox_share_30d" DECIMAL(7,4),
  "our_stock" INTEGER,
  "our_units_sold_30d" INTEGER,
  "refreshed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "repricer_market_snapshot_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "repricer_market_snapshot_org_id_product_id_key"
  ON "repricer_market_snapshot"("org_id", "product_id");
