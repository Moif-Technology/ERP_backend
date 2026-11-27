-- 142_kot_offline_sync.sql
-- Restaurant POS (Deyno Pro) offline billing + autosync.
--   ops.kot_master.client_uuid : id of the LAST till operation (KOT create or append)
--                                applied to this KOT. A retried upload carrying the same
--                                id returns the KOT as it is instead of inserting the
--                                lines again (lost response, offline sync).
-- Bills reuse ops.sales_master.client_uuid / offline_bill_no from migration 138.

ALTER TABLE ops.kot_master
  ADD COLUMN IF NOT EXISTS client_uuid VARCHAR(64);

CREATE UNIQUE INDEX IF NOT EXISTS uq_ops_kot_master_company_client_uuid
  ON ops.kot_master (company_id, client_uuid)
  WHERE client_uuid IS NOT NULL;
