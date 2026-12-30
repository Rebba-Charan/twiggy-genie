ALTER TABLE "Order" ADD COLUMN "nextStatusAt" DATETIME;

UPDATE "Order"
SET "nextStatusAt" = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE "status" IN ('PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY');

CREATE INDEX "Order_status_nextStatusAt_idx" ON "Order"("status", "nextStatusAt");
