-- 145: Counter close — cash counted by denomination (Counter-pos Z report).
-- Shape: [{"value":500,"count":3},{"value":0.5,"count":4}] — note value (not label) + count, counted notes only.
-- NULL = cashier typed the collected amount without counting notes, or close saved before this migration.
ALTER TABLE ops.counter_close
  ADD COLUMN IF NOT EXISTS cash_denoms JSONB;
