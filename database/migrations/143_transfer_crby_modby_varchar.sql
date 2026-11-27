-- ops.transfer_master / ops.transfer_detail: created_by / modified_by store the
-- user display name (VARCHAR), not a staff id — same as 074/086/087.
-- Pre-existing production tables still had BIGINT here, so creating a stock
-- transfer failed with: invalid input syntax for type bigint: "<user name>".
-- Re-runnable (ALTER to the same type is a no-op).
BEGIN;

ALTER TABLE ops.transfer_master
  ALTER COLUMN created_by TYPE VARCHAR(50)
  USING (CASE WHEN created_by IS NULL THEN NULL ELSE created_by::text END),
  ALTER COLUMN modified_by TYPE VARCHAR(50)
  USING (CASE WHEN modified_by IS NULL THEN NULL ELSE modified_by::text END),
  ALTER COLUMN posted_by TYPE VARCHAR(50)
  USING (CASE WHEN posted_by IS NULL THEN NULL ELSE posted_by::text END),
  ALTER COLUMN cancelled_by TYPE VARCHAR(50)
  USING (CASE WHEN cancelled_by IS NULL THEN NULL ELSE cancelled_by::text END);

ALTER TABLE ops.transfer_detail
  ALTER COLUMN created_by TYPE VARCHAR(50)
  USING (CASE WHEN created_by IS NULL THEN NULL ELSE created_by::text END),
  ALTER COLUMN modified_by TYPE VARCHAR(50)
  USING (CASE WHEN modified_by IS NULL THEN NULL ELSE modified_by::text END);

COMMIT;
