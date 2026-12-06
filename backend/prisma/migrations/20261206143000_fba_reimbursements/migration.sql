CREATE TABLE "fba_reimbursements" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "reimbursement_id" TEXT NOT NULL,
    "reason" TEXT NOT NULL DEFAULT '',
    "reference_id" TEXT NOT NULL DEFAULT '',
    "seller_sku" TEXT NOT NULL DEFAULT '',
    "amount_total" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL DEFAULT 'GBP',
    "approval_date" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fba_reimbursements_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "fba_reimbursements_user_id_reimbursement_id_seller_sku_reference_id_key" ON "fba_reimbursements"("user_id", "reimbursement_id", "seller_sku", "reference_id");

CREATE INDEX "fba_reimbursements_user_id_reference_id_idx" ON "fba_reimbursements"("user_id", "reference_id");

ALTER TABLE "fba_reimbursements" ADD CONSTRAINT "fba_reimbursements_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
