DROP INDEX IF EXISTS ops.uq_ops_kot_master_company_client_uuid;

ALTER TABLE ops.kot_master
  DROP COLUMN IF EXISTS client_uuid;
