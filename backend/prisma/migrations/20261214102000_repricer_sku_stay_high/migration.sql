ALTER TABLE "repricer_selected_skus" ADD COLUMN IF NOT EXISTS "stay_high" BOOLEAN NOT NULL DEFAULT false;
