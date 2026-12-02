ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "keepa_buy_box_avg90" DECIMAL(10,2);
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "keepa_buy_box_avg90_at" TIMESTAMP(3);

ALTER TABLE "repricer_selected_skus" ADD COLUMN IF NOT EXISTS "price_walk_up_at" TIMESTAMP(3);
