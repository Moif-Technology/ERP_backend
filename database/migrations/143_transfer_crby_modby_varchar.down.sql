-- Reverse of 143: back to BIGINT. Non-numeric names become NULL.
BEGIN;

ALTER TABLE ops.transfer_master
  ALTER COLUMN created_by TYPE BIGINT
  USING (CASE WHEN created_by ~ '^[0-9]+$' THEN created_by::bigint ELSE NULL END),
  ALTER COLUMN modified_by TYPE BIGINT
  USING (CASE WHEN modified_by ~ '^[0-9]+$' THEN modified_by::bigint ELSE NULL END),
  ALTER COLUMN posted_by TYPE BIGINT
  USING (CASE WHEN posted_by ~ '^[0-9]+$' THEN posted_by::bigint ELSE NULL END),
  ALTER COLUMN cancelled_by TYPE BIGINT
  USING (CASE WHEN cancelled_by ~ '^[0-9]+$' THEN cancelled_by::bigint ELSE NULL END);

ALTER TABLE ops.transfer_detail
  ALTER COLUMN created_by TYPE BIGINT
  USING (CASE WHEN created_by ~ '^[0-9]+$' THEN created_by::bigint ELSE NULL END),
  ALTER COLUMN modified_by TYPE BIGINT
  USING (CASE WHEN modified_by ~ '^[0-9]+$' THEN modified_by::bigint ELSE NULL END);

COMMIT;
