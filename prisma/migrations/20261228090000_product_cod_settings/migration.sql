-- AlterTable: per-product cash on delivery settings (off by default)
ALTER TABLE "products" ADD COLUMN "codEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "products" ADD COLUMN "codAdvanceAmount" DECIMAL(12,2) NOT NULL DEFAULT 0;

-- AlterTable: advance paid online on a cash on delivery order
ALTER TABLE "orders" ADD COLUMN "codAdvancePaid" DECIMAL(12,2) NOT NULL DEFAULT 0;
