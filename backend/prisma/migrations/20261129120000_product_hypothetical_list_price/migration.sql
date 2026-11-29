ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "hypothetical_list_price" DECIMAL(10,2);
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "hypothetical_list_price_updated_at" TIMESTAMP(3);
