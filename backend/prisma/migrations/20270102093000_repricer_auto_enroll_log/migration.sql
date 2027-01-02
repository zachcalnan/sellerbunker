-- CreateTable
CREATE TABLE "repricer_auto_enroll_logs" (
    "id" TEXT NOT NULL,
    "org_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "first_enrolled_at" TIMESTAMP(3) NOT NULL,
    "opted_out_at" TIMESTAMP(3),
    "reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "repricer_auto_enroll_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "repricer_auto_enroll_logs_org_id_product_id_key" ON "repricer_auto_enroll_logs"("org_id", "product_id");

-- CreateIndex
CREATE INDEX "repricer_auto_enroll_logs_org_id_idx" ON "repricer_auto_enroll_logs"("org_id");

-- CreateIndex
CREATE INDEX "repricer_auto_enroll_logs_product_id_idx" ON "repricer_auto_enroll_logs"("product_id");

-- AddForeignKey
ALTER TABLE "repricer_auto_enroll_logs" ADD CONSTRAINT "repricer_auto_enroll_logs_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repricer_auto_enroll_logs" ADD CONSTRAINT "repricer_auto_enroll_logs_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Existing repricer SKUs have already been seen by auto-enrol.
INSERT INTO "repricer_auto_enroll_logs" ("id", "org_id", "product_id", "first_enrolled_at", "created_at", "updated_at")
SELECT
    md5(s."org_id" || ':' || s."product_id" || ':auto-enroll'),
    s."org_id",
    s."product_id",
    COALESCE(s."created_at", CURRENT_TIMESTAMP),
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
FROM "repricer_selected_skus" s
ON CONFLICT ("org_id", "product_id") DO NOTHING;

-- MQ-EPXP-ERJB was removed from the repricer to sell at a fixed price; keep it opted out.
INSERT INTO "repricer_auto_enroll_logs" ("id", "org_id", "product_id", "first_enrolled_at", "opted_out_at", "reason", "created_at", "updated_at")
SELECT
    md5(m."org_id" || ':' || p."id" || ':auto-enroll'),
    m."org_id",
    p."id",
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP,
    'removed_from_repricer',
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
FROM "products" p
JOIN "organization_memberships" m ON m."user_id" = p."user_id"
WHERE p."sku" = 'MQ-EPXP-ERJB'
ON CONFLICT ("org_id", "product_id") DO UPDATE
SET
    "opted_out_at" = COALESCE("repricer_auto_enroll_logs"."opted_out_at", CURRENT_TIMESTAMP),
    "reason" = 'removed_from_repricer',
    "updated_at" = CURRENT_TIMESTAMP;
