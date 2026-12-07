-- 154_sales_local_bill_no.sql
-- Manual (handwritten) bill number given to the customer when the till went down mid-bill;
-- the bill is entered online later and this records the paper number. Kept apart from
-- offline_bill_no (138), which marks bills really made offline on the till and synced.
-- Prod already had a legacy, unused local_bill_no NUMERIC (all NULL on 2026-11-27):
-- convert it to text so numbers like "M-0123" fit.
ALTER TABLE ops.sales_master
  ADD COLUMN IF NOT EXISTS local_bill_no VARCHAR(40);
ALTER TABLE ops.sales_master
  ALTER COLUMN local_bill_no TYPE VARCHAR(40) USING local_bill_no::text;
